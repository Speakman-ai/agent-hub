import { workbenchOverlay } from './codeview/workbenchOverlay';
import { useState, useRef, useEffect, useCallback, forwardRef, useImperativeHandle } from 'react';
import { ScrollText } from 'lucide-react';
import { spliceBlockAtCaret } from '../utils/fileRef';
import { partitionAttachmentFiles } from '../utils/attachmentValidation';
import { useVoiceRecorder } from '../hooks/useVoiceRecorder';
import { formatShortcut, getPlatform } from '../utils/shortcuts';
import { isImeComposing } from '../utils/keyboard';
import { useHubChatRefPicker } from './HubChatRefs';
import { useCodeRefPicker } from './CodeRefPicker';
import { encodeComposerCodeRefs } from '../utils/codeRefs';
import { locateChatMarkdownCode } from '../utils/hubChatMarkdown';
import {
  addComposerMention,
  decodeToComposer,
  encodeComposerMentions,
  insertMentionText,
  reconcileComposerMentions,
  type ComposerMention,
} from '@shared/utils/hubChatRefs';
import {
  filterRuleMentions,
  ruleMention,
  type RuleMentionOption,
  createRuleMentionLoader,
} from '@shared/utils/ruleMentions';
import { useComposerRules } from '@shared/hooks/useComposerRules';
import { api } from '../utils/api';
import SuggestedReplies from './SuggestedReplies';
import { chipsVisible, restoreChipsOnFailedSend } from '@shared/utils/suggestedReplies';

const loadComposerRules = createRuleMentionLoader({
  committed: (projectId, sessionId) => api.getProjectRules(projectId, sessionId),
  personal: (projectId) => api.listPersonalRules(projectId),
});

// Keep in sync with the `toggle-microphone` entry in utils/shortcuts.js.
const MIC_TOGGLE_BINDING = 'Mod+Alt+M';

// genId() only works in secure contexts (HTTPS / localhost).
// Fall back to Math.random-based ID for plain HTTP (e.g. remote EC2 over HTTP).
const genId = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c: any) => {
        const r = (Math.random() * 16) | 0;
        return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
      });

export { pickAudioMimeType, baseAudioContentType } from '../hooks/useVoiceRecorder';

function MessageInput(
  {
    onSend,
    onCancel,
    disabled: disabledProp,
    disabledReason = null,
    statusNote = null,
    isProcessing,
    queueLength = 0,
    agentColor,
    skills,
    askMode,
    consultMode = askMode,
    composerPlaceholder = null,
    readOnly,
    draftKey,
    onFileError,
    composerPrefill,
    onComposerPrefillClear,
    onReplaceQueuedMessage,
    sessionAgents = [],
    enableMentions = false,
    toolbarStart = null,
    codeRefSearchApi = null,
    rulesProjectId = null,
    rulesSessionId = null,
    suggestedReplies = null,
    suggestedRepliesKey = null,
  }: any,
  ref: any,
) {
  // Per-session (per-draftKey) draft store. Lives for the component's lifetime
  // so switching agents/sessions preserves each composer's unsent text.
  // When `draftKey` changes, we stash the current draft under the previous key
  // and load the new key's draft (empty if none). This uses React's
  // "set state during render" pattern to keep the swap in sync with the prop.
  // A reason (e.g. the session's machine is offline) disables the composer and is shown above it.
  const disabled = disabledProp || !!disabledReason;
  // The reply set this composer already sent from. The transcript only drops
  // the chips when the server echoes the message, so without this a second tap
  // in that gap would send twice.
  const [consumedRepliesKey, setConsumedRepliesKey] = useState<string | null>(null);
  const sendConsumingChips = (content: string, imgs: any[], opts: any) => {
    const key = suggestedRepliesKey;
    if (key !== null) setConsumedRepliesKey(key);
    const result = onSend(content, imgs, opts);
    if (key !== null) {
      restoreChipsOnFailedSend(result, () =>
        setConsumedRepliesKey((cur) => (cur === key ? null : cur)),
      );
    }
    return result;
  };
  // Typing to queue mid-turn is allowed, except when the reason says nothing can be sent.
  const processingAllowsInput = isProcessing && !disabledReason;
  const draftsRef = useRef<Map<any, any>>(new Map());
  const [activeKey, setActiveKey] = useState(draftKey);
  // Fresh Map on mount means no stored draft is reachable here — start empty.
  const [value, setValue] = useState('');

  const [images, setImages] = useState<any[]>([]); // [{id, name, dataUrl, file?, type?}]
  const [dragOver, setDragOver] = useState(false);
  const textareaRef = useRef<any>(null);
  // `#` tags (cards, sessions, tickets, PRs) inserted from the picker, tracked
  // by offset and swapped for `@[label](kind:id)` tokens on send.
  // `mentionsTextRef` is the text those offsets belong to; any other write to
  // `value` (voice, slash insert, prefill) is reconciled in an effect.
  const [refMentions, setRefMentions] = useState<ComposerMention[]>([]);
  const mentionsTextRef = useRef('');
  const mentionDraftsRef = useRef<Map<any, ComposerMention[]>>(new Map());
  // Code mode: `@` file and symbol tags, tracked the same way and sent as
  // their path and line range (`encodeComposerCodeRefs`). The main window
  // passes the Code view's search bound to this session.
  const codeRefApi = codeRefSearchApi ?? null;
  const [codeRefs, setCodeRefs] = useState<ComposerMention[]>([]);
  const codeRefsTextRef = useRef('');
  const codeRefDraftsRef = useRef<Map<any, ComposerMention[]>>(new Map());
  const fileInputRef = useRef<any>(null);

  // Caret position captured the moment the user clicks the mic. The
  // transcribed text is spliced in at that location so the user can keep
  // typing during the upload without losing their insertion point.
  const transcribeAnchorRef = useRef<any>(null);

  // Slash-command autocomplete state
  const [slashQuery, setSlashQuery] = useState<any>(null); // null = closed, string = filter
  const [slashIndex, setSlashIndex] = useState(0); // highlighted item
  const [slashStart, setSlashStart] = useState<any>(null); // cursor pos of the '/'
  const popupRef = useRef<any>(null);
  const mentionPopupRef = useRef<any>(null);

  // @mention autocomplete (multi-agent sessions)
  const [mentionQuery, setMentionQuery] = useState<any>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionStart, setMentionStart] = useState<any>(null);

  const mentionsEnabled = enableMentions && sessionAgents.length > 1;
  // `@` also attaches rules (committed and personal) to the message.
  // True while the caret sits after an `@word`: the rule list is reloaded
  // each time this turns on (in the plain and the Code mode picker alike).
  const [atQueryStart, setAtQueryStart] = useState<number | null>(null);
  const ruleOptions: RuleMentionOption[] = useComposerRules(
    loadComposerRules,
    rulesProjectId,
    rulesSessionId,
    atQueryStart === null ? null : String(atQueryStart),
  );
  const atPickerEnabled = mentionsEnabled || !!rulesProjectId;

  // Swap draft when draftKey changes (during render, before any effects run)
  if (activeKey !== draftKey) {
    draftsRef.current.set(activeKey, value);
    mentionDraftsRef.current.set(activeKey, refMentions);
    codeRefDraftsRef.current.set(activeKey, codeRefs);
    const nextDraft = draftsRef.current.get(draftKey) ?? '';
    setValue(nextDraft);
    setRefMentions(mentionDraftsRef.current.get(draftKey) ?? []);
    setCodeRefs(codeRefDraftsRef.current.get(draftKey) ?? []);
    mentionsTextRef.current = nextDraft;
    codeRefsTextRef.current = nextDraft;
    setActiveKey(draftKey);
    // Reset transient slash-autocomplete state when switching sessions
    setSlashQuery(null);
    setSlashStart(null);
    setSlashIndex(0);
    setMentionQuery(null);
    setMentionStart(null);
    setMentionIndex(0);
    // Clear media attachments on session switch.
    // deferred (blob URLs complicate it); for now keep the composer's attach
    // state in lockstep with the text draft so A's thumbnails don't bleed into
    // B's composer. Revoke any active blob URLs first to avoid leaks.
    if (images.length > 0) {
      for (const img of images) {
        if ((img.type === 'video' || img.type === 'file') && img.dataUrl?.startsWith('blob:')) {
          URL.revokeObjectURL(img.dataUrl);
        }
      }
      setImages([]);
    }
  }

  const refPicker = useHubChatRefPicker({
    value,
    mentions: refMentions,
    onChange: (text, mentions) => {
      mentionsTextRef.current = text;
      setValue(text);
      setRefMentions(mentions);
    },
    textareaRef,
    // `@` stays the multi-agent addressing picker below, or the code picker in Code mode.
    triggers: ['#'],
  });

  // In Code mode `@` opens one picker for files, symbols and (in multi-agent
  // sessions) agents; the agent-only picker below stays off there.
  const codeRefPicker = useCodeRefPicker({
    api: codeRefApi,
    value,
    codeRefs,
    onChange: (text, refs) => {
      setAtQueryStart(null);
      codeRefsTextRef.current = text;
      setValue(text);
      setCodeRefs(refs);
    },
    textareaRef,
    agents: enableMentions && sessionAgents.length > 1 ? sessionAgents : [],
    rules: ruleOptions,
    onMention: (prevText, nextText, mention, caret) => {
      setAtQueryStart(null);
      mentionsTextRef.current = nextText;
      setRefMentions((ms) =>
        addComposerMention(reconcileComposerMentions(prevText, nextText, ms, caret), mention),
      );
    },
    notify: (message) => onFileError?.(message),
  });

  useEffect(() => {
    if (value === mentionsTextRef.current) return;
    const prev = mentionsTextRef.current;
    mentionsTextRef.current = value;
    setRefMentions((ms) => reconcileComposerMentions(prev, value, ms));
  }, [value]);

  useEffect(() => {
    if (value === codeRefsTextRef.current) return;
    const prev = codeRefsTextRef.current;
    codeRefsTextRef.current = value;
    setCodeRefs((rs) => reconcileComposerMentions(prev, value, rs));
  }, [value]);

  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = Math.min(textareaRef.current.scrollHeight, 200) + 'px';
    }
  }, [value]);

  // Focus on mount and when not disabled
  useEffect(() => {
    if (!disabled && textareaRef.current) {
      textareaRef.current.focus();
    }
  }, [disabled]);

  // Slash-command autocomplete helpers

  const filteredSkills = (skills || []).filter((s: any) =>
    slashQuery === null
      ? false
      : (s.name || s.id || '').toLowerCase().includes(slashQuery.toLowerCase()) ||
        (s.description || '').toLowerCase().includes(slashQuery.toLowerCase()),
  );

  // Reset index when query changes
  useEffect(() => {
    setSlashIndex(0);
  }, [slashQuery]);

  // Keep highlighted item scrolled into view
  useEffect(() => {
    if (popupRef.current && slashQuery !== null) {
      const active = popupRef.current.querySelector('[data-active="true"]');
      if (active) active.scrollIntoView({ block: 'nearest' });
    }
  }, [slashIndex, slashQuery]);

  const closeSlash = useCallback(() => {
    setSlashQuery(null);
    setSlashStart(null);
    setSlashIndex(0);
  }, []);

  const closeMention = useCallback(() => {
    setMentionQuery(null);
    setMentionStart(null);
    setMentionIndex(0);
  }, []);

  const mentionAgents = mentionsEnabled
    ? sessionAgents.filter(
        (a: any, index: number, roster: any[]) =>
          mentionQuery !== null &&
          a.name.toLowerCase().includes(mentionQuery.toLowerCase()) &&
          roster.findIndex((candidate: any) => candidate.id === a.id) === index,
      )
    : [];
  const mentionRules = mentionQuery !== null ? filterRuleMentions(ruleOptions, mentionQuery) : [];
  // One list for the `@` popup: agents to address, then rules to attach.
  const mentionItems: Array<
    { type: 'agent'; agent: any } | { type: 'rule'; rule: RuleMentionOption }
  > = [
    ...mentionAgents.map((agent: any) => ({ type: 'agent' as const, agent })),
    ...mentionRules.map((rule) => ({ type: 'rule' as const, rule })),
  ];

  useEffect(() => {
    setMentionIndex(0);
  }, [mentionQuery]);

  const insertMention = useCallback(
    (agentName: any) => {
      if (mentionStart === null) return;
      const before = value.slice(0, mentionStart);
      const after = value.slice(textareaRef.current?.selectionStart || value.length);
      const newValue = `${before}@${agentName} ${after}`;
      setAtQueryStart(null);
      setValue(newValue);
      closeMention();
      requestAnimationFrame(() => {
        const pos = before.length + agentName.length + 2;
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(pos, pos);
      });
    },
    [value, mentionStart, closeMention],
  );

  /** Inserts a picked rule as `@name`, tracked so it sends as its `rule:` token. */
  const insertRuleMention = (name: string) => {
    if (mentionStart === null) return;
    setAtQueryStart(null);
    const picked = ruleMention(name);
    if (!picked) return;
    const caret = textareaRef.current?.selectionStart ?? value.length;
    const next = insertMentionText(value, mentionStart, caret, picked.display);
    const carried = reconcileComposerMentions(value, next.text, refMentions, next.caret);
    mentionsTextRef.current = next.text;
    setValue(next.text);
    setRefMentions(
      addComposerMention(carried, {
        display: picked.display,
        token: picked.token,
        at: mentionStart,
      }),
    );
    closeMention();
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(next.caret, next.caret);
    });
  };

  const pickMentionItem = (item: (typeof mentionItems)[number]) => {
    if (item.type === 'agent') insertMention(item.agent.name);
    else insertRuleMention(item.rule.name);
  };

  const insertSkill = useCallback(
    (skillId: any) => {
      if (slashStart === null) return;
      const before = value.slice(0, slashStart);
      const cursorPos = textareaRef.current?.selectionStart || value.length;
      const after = value.slice(cursorPos);
      const newValue = `${before}/${skillId} ${after}`;
      setValue(newValue);
      closeSlash();
      requestAnimationFrame(() => {
        const pos = before.length + skillId.length + 2; // / + name + space
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(pos, pos);
      });
    },
    [value, slashStart, closeSlash],
  );

  // Voice transcription

  // Inserts `text` at the captured caret position (or appends to the end
  // if no anchor was captured). Joins with a single space when splicing
  // into existing content so words don't run together.
  const insertTranscriptAtAnchor = useCallback((text: any) => {
    if (!text) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    setValue((prev: any) => {
      const anchor =
        transcribeAnchorRef.current === null || transcribeAnchorRef.current === undefined
          ? prev.length
          : Math.min(Math.max(0, transcribeAnchorRef.current), prev.length);
      const before = prev.slice(0, anchor);
      const after = prev.slice(anchor);
      const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
      const needsTrailingSpace = after.length > 0 && !/^\s/.test(after);
      const insertion = (needsLeadingSpace ? ' ' : '') + trimmed + (needsTrailingSpace ? ' ' : '');
      const next = before + insertion + after;
      // Restore focus + caret to just after the inserted text. RAF defers
      // until React has committed the new value.
      const caret = before.length + insertion.length;
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (ta) {
          ta.focus();
          try {
            ta.setSelectionRange(caret, caret);
          } catch {
            /* setSelectionRange can throw if textarea was unmounted */
          }
        }
      });
      return next;
    });
    transcribeAnchorRef.current = null;
  }, []);

  const reportTranscribeError = useCallback(
    (msg: any) => {
      if (typeof onFileError === 'function') onFileError(msg);
      else if (typeof window !== 'undefined') console.warn('[transcribe]', msg);
    },
    [onFileError],
  );

  const {
    isRecording,
    isTranscribing,
    toggle: handleMicClick,
    cancel: cancelVoice,
  } = useVoiceRecorder({
    onTranscript: insertTranscriptAtAnchor,
    onError: reportTranscribeError,
    // Capture caret BEFORE the permission prompt steals focus.
    onStart: () => {
      transcribeAnchorRef.current = textareaRef.current?.selectionStart ?? value.length;
    },
  });

  // Cancel an in-flight recording or upload on session switch so audio from
  // session A's prompt can't land in session B's composer.
  useEffect(() => cancelVoice, [draftKey, cancelVoice]);

  // The mic button is disabled when the composer is disabled (and not mid-stream)
  // or while a transcription upload is in flight. Mirror that exact condition so
  // the keyboard shortcut is a true no-op whenever the button itself isn't.
  const micDisabled = (disabled && !processingAllowsInput) || isTranscribing;

  // Human-readable chord for the mic button tooltip (e.g. "⌘⌥M" / "Ctrl+Alt+M").
  const micShortcutLabel = formatShortcut(MIC_TOGGLE_BINDING, getPlatform());

  // Expose an imperative toggle so the global keyboard shortcut (wired in
  // App.jsx via useKeyboardShortcuts) can start/stop voice input on the active
  // composer without prop-drilling the recording state up the tree.
  useImperativeHandle(
    ref,
    () => ({
      toggleRecording: () => {
        if (micDisabled) return false;
        handleMicClick();
        return true;
      },
      isRecording: () => isRecording,
      // Code mode: an editor selection goes in at the caret as its own block,
      // then the composer takes focus. Never sends.
      insertBlock: (text: string) => {
        if (!text) return false;
        const ta = textareaRef.current;
        let caret = 0;
        setValue((prev: string) => {
          const at = typeof ta?.selectionStart === 'number' ? ta.selectionStart : prev.length;
          const next = spliceBlockAtCaret(prev, at, text);
          caret = next.caret;
          return next.value;
        });
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (!el) return;
          el.focus();
          try {
            el.setSelectionRange(caret, caret);
          } catch {
            /* setSelectionRange can throw if the textarea was unmounted */
          }
        });
        return true;
      },
    }),
    [micDisabled, handleMicClick, isRecording],
  );

  // Image helpers (unchanged)

  // Resize image using canvas to keep uploads reasonable
  const resizeImage = useCallback((dataUrl: any, maxDim: any = 2000) => {
    return new Promise((resolve: any) => {
      const img = new Image();
      img.onload = () => {
        if (img.width <= maxDim && img.height <= maxDim) {
          resolve(dataUrl);
          return;
        }
        const scale = maxDim / Math.max(img.width, img.height);
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext('2d');
        ctx!.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/png'));
      };
      img.src = dataUrl;
    });
  }, []);

  const addImageFiles = useCallback(
    async (files: any) => {
      // Pre-flight validation: reject files that would blow the 100 MB server
      // limit (or are empty) *before* the user hits Send. Without this the
      // upload would fail silently in handleSend and the text would go through
      // without the video — exactly the "videos don't go through in chat" bug.
      const { accepted, rejected } = partitionAttachmentFiles(Array.from(files));
      if (rejected.length > 0 && typeof onFileError === 'function') {
        for (const { reason } of rejected) onFileError(reason);
      }
      const list = accepted;
      if (list.length === 0) return;

      const newImages: any[] = [];
      for (const file of list) {
        if (file.type.startsWith('video/')) {
          const previewUrl = URL.createObjectURL(file);
          newImages.push({
            id: genId(),
            name: file.name,
            dataUrl: previewUrl,
            file,
            type: 'video',
          });
        } else if (
          file.type.startsWith('image/') ||
          (!file.type && /\.(jpe?g|png|gif|webp|bmp|svg)$/i.test(file.name))
        ) {
          const dataUrl = await new Promise((resolve: any) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.readAsDataURL(file);
          });
          const resized = await resizeImage(dataUrl);
          newImages.push({
            id: genId(),
            name: file.name,
            dataUrl: resized,
            type: 'image',
          });
        } else {
          newImages.push({
            id: genId(),
            name: file.name,
            dataUrl: null,
            file,
            type: 'file',
          });
        }
      }
      setImages((prev: any) => [...prev, ...newImages]);
    },
    [resizeImage, onFileError],
  );

  const removeImage = useCallback((id: any) => {
    setImages((prev: any) => {
      const removed = prev.find((img: any) => img.id === id);
      if (
        (removed?.type === 'video' || removed?.type === 'file') &&
        removed.dataUrl?.startsWith('blob:')
      ) {
        URL.revokeObjectURL(removed.dataUrl);
      }
      return prev.filter((img: any) => img.id !== id);
    });
  }, []);

  // Input handlers

  const handleInputChange = (e: any) => {
    const val = e.target.value;
    const cursor = e.target.selectionStart;
    refPicker.handleChange(val, cursor);

    // Detect / trigger at start of input or after a newline
    const textBeforeCursor = val.slice(0, cursor);
    const atQuery = rulesProjectId ? /(^|\s)@[^\s]*$/.exec(textBeforeCursor) : null;
    setAtQueryStart(atQuery ? atQuery.index + atQuery[1].length : null);
    const slashMatch = textBeforeCursor.match(/(^|\n)\/([a-zA-Z0-9_.-]*)$/);
    if (slashMatch && skills?.length > 0) {
      const query = slashMatch[2];
      const slashPos = textBeforeCursor.length - slashMatch[0].length + slashMatch[1].length;
      setSlashQuery(query);
      setSlashStart(slashPos);
      closeMention();
      refPicker.close();
      codeRefPicker.close();
    } else {
      closeSlash();
      codeRefPicker.refresh(val, cursor);
      if (atPickerEnabled && !codeRefPicker.enabled) {
        const atMatch = textBeforeCursor.match(/(^|[\s])@([^\s]*)$/);
        const atPos = atMatch
          ? textBeforeCursor.length - atMatch[0].length + (atMatch[1] ? 1 : 0)
          : -1;
        // A rule already picked at this `@` is not a query.
        if (atMatch && !refMentions.some((m) => m.at === atPos)) {
          const query = atMatch[2];
          setMentionQuery(query);
          setMentionStart(atPos);
        } else {
          closeMention();
        }
      } else {
        closeMention();
      }
    }
  };

  const editingQueuedMessage = Boolean(composerPrefill?.messageId);

  useEffect(() => {
    if (!composerPrefill?.content) return;
    const decoded = decodeToComposer(composerPrefill.content, locateChatMarkdownCode);
    mentionsTextRef.current = decoded.text;
    setValue(decoded.text);
    setRefMentions(decoded.mentions);
    if (images.length > 0) {
      images.forEach((img: any) => {
        if ((img.type === 'video' || img.type === 'file') && img.dataUrl?.startsWith('blob:')) {
          URL.revokeObjectURL(img.dataUrl);
        }
      });
      setImages([]);
    }
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      const len = textareaRef.current?.value?.length ?? 0;
      textareaRef.current?.setSelectionRange?.(len, len);
    });
  }, [composerPrefill?.messageId, composerPrefill?.content]);

  const handleSubmit = ({ interrupt = false }: any = {}) => {
    if ((!value.trim() && images.length === 0) || disabled) return;
    setAtQueryStart(null);
    // Encode before trimming: mention offsets index the untrimmed text.
    const withCodeRefs = encodeComposerCodeRefs(value, codeRefs, refMentions);
    const trimmed = encodeComposerMentions(
      withCodeRefs.text,
      withCodeRefs.mentions,
      locateChatMarkdownCode,
    ).trim();

    if (composerPrefill?.messageId && onReplaceQueuedMessage) {
      if (images.length > 0) {
        onFileError?.(
          'Editing a queued message only updates the text. Remove attachments and try again, or cancel edit first.',
        );
        return;
      }
      onReplaceQueuedMessage(composerPrefill.messageId, trimmed);
      setValue('');
      onComposerPrefillClear?.();
      closeSlash();
      return;
    }

    // Mid-stream: queue by default; interrupt only when explicitly requested
    // (e.g. the amber Interrupt button). Enter never interrupts on its own.
    const shouldInterrupt = isProcessing && interrupt;
    const hasVideo = images.some((img: any) => img.type === 'video');
    const hasFile = images.some((img: any) => img.type === 'file');
    const fallbackText = hasFile
      ? '(file attached)'
      : hasVideo
        ? '(media attached)'
        : '(image attached)';
    sendConsumingChips(trimmed || fallbackText, images, { interrupt: shouldInterrupt });
    setValue('');
    // Revoke blob URLs for videos before clearing to prevent memory leaks
    images.forEach((img: any) => {
      if ((img.type === 'video' || img.type === 'file') && img.dataUrl?.startsWith('blob:')) {
        URL.revokeObjectURL(img.dataUrl);
      }
    });
    setImages([]);
    closeSlash();
    closeMention();
  };

  const handleKeyDown = (e: any) => {
    // During IME composition Enter, arrows, and Escape belong to the IME: they
    // must not send, pick an autocomplete row, or cancel.
    if (isImeComposing(e)) return;
    if (refPicker.handleKeyDown(e)) return;
    if (codeRefPicker.handleKeyDown(e)) return;
    if (mentionQuery !== null && mentionItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionIndex((i: any) => (i + 1) % mentionItems.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionIndex((i: any) => (i - 1 + mentionItems.length) % mentionItems.length);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault();
        pickMentionItem(mentionItems[mentionIndex] ?? mentionItems[0]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMention();
        return;
      }
    }

    // Slash-command autocomplete navigation
    if (slashQuery !== null && filteredSkills.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashIndex((i: any) => (i + 1) % filteredSkills.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashIndex((i: any) => (i - 1 + filteredSkills.length) % filteredSkills.length);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault();
        insertSkill(filteredSkills[slashIndex].id);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeSlash();
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      // Enter queues by default, even mid-stream. To interrupt, click the
      // explicit amber Interrupt button (or edit the message while queued).
      handleSubmit();
    }
    if (e.key === 'Escape' && isProcessing) {
      onCancel?.();
    }
  };

  // Handle paste for screenshots
  const handlePaste = useCallback(
    (e: any) => {
      const items = e.clipboardData?.items;
      if (!items) return;

      const mediaItems = Array.from(items).filter(
        (item: any) => item.type.startsWith('image/') || item.type.startsWith('video/'),
      );
      if (mediaItems.length === 0) return;

      e.preventDefault();
      const files = mediaItems.map((item: any) => item.getAsFile()).filter(Boolean);
      addImageFiles(files);
    },
    [addImageFiles],
  );

  // Drag and drop handlers
  const handleDragOver = useCallback((e: any) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(true);
  }, []);

  const handleDragLeave = useCallback((e: any) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
  }, []);

  const handleDrop = useCallback(
    (e: any) => {
      e.preventDefault();
      e.stopPropagation();
      setDragOver(false);
      if (e.dataTransfer?.files) {
        addImageFiles(e.dataTransfer.files);
      }
    },
    [addImageFiles],
  );

  const handleFileSelect = useCallback(
    (e: any) => {
      if (e.target.files) {
        addImageFiles(e.target.files);
        e.target.value = '';
      }
    },
    [addImageFiles],
  );

  // Read-only sessions (currently reviewer threads spawned by the Finalize
  // review phase) render only a banner — no composer, no send button, no
  // drag-drop affordance. Reviewer threads are shared with the whole
  // org and server-side writes are gated to the system spawn path; this
  // hides the UX so users don't try to type into a thread they can't
  // post to.
  if (readOnly) {
    return (
      <div className="border-t border-gray-800 p-3 md:p-4 safe-bottom">
        <div
          data-testid="reviewer-readonly-banner"
          className="flex items-center gap-2 px-3 py-2 bg-purple-900/20 border border-purple-800/40 rounded-lg text-xs text-purple-300"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            className="h-3.5 w-3.5 flex-shrink-0"
            viewBox="0 0 20 20"
            fill="currentColor"
            aria-hidden="true"
          >
            <path
              fillRule="evenodd"
              d="M10 18a8 8 0 100-16 8 8 0 000 16zM9 9a1 1 0 012 0v4a1 1 0 11-2 0V9zm1-4a1 1 0 100 2 1 1 0 000-2z"
              clipRule="evenodd"
            />
          </svg>
          <span>
            Reviewer thread, read-only. This conversation is shared with everyone on this server.
          </span>
        </div>
      </div>
    );
  }

  return (
    <div
      data-tour="chat-composer"
      className={`min-w-0 max-w-full border-t border-gray-800 p-3 md:p-4 safe-bottom transition-colors ${
        dragOver ? 'bg-blue-900/20 border-blue-500' : ''
      }`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {disabledReason && (
        <div
          role="status"
          className="mb-2 px-3 py-2 bg-gray-800/60 border border-gray-700 rounded-lg text-xs text-gray-300"
          data-testid="composer-disabled-reason"
        >
          {disabledReason}
        </div>
      )}
      {/* Chips go away as soon as the user types, attaches, or a turn runs. */}
      {suggestedReplies?.length > 0 &&
        chipsVisible(suggestedRepliesKey, consumedRepliesKey) &&
        !value.trim() &&
        images.length === 0 &&
        !isProcessing &&
        !disabled &&
        !editingQueuedMessage && (
          <SuggestedReplies
            replies={suggestedReplies}
            agentColor={agentColor}
            onPick={(reply) => sendConsumingChips(reply, [], {})}
          />
        )}
      {editingQueuedMessage && (
        <div
          className="flex items-center justify-between gap-2 mb-2 px-2 py-1.5 bg-amber-900/20 border border-amber-800/40 rounded-lg text-xs text-amber-200/90"
          data-testid="composer-edit-queued-banner"
        >
          <span>
            Editing queued message (text only — your queue slot is kept until you send or cancel)
          </span>
          <button
            type="button"
            onClick={() => {
              onComposerPrefillClear?.();
              setValue('');
            }}
            className="text-amber-300/80 hover:text-amber-100 shrink-0"
          >
            Cancel edit
          </button>
        </div>
      )}
      {/* Media / file previews */}
      {images.length > 0 && (
        <div className="flex flex-wrap gap-2 mb-2 px-1">
          {images.map((img: any) => (
            <div key={img.id} className="relative group">
              {img.type === 'video' ? (
                <div className="h-16 w-20 rounded-lg border border-gray-700 bg-gray-800 flex items-center justify-center overflow-hidden relative">
                  <video src={img.dataUrl} className="h-full w-full object-cover" muted />
                  <div className="absolute inset-0 flex items-center justify-center bg-black/40">
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      className="h-6 w-6 text-white/80"
                      viewBox="0 0 20 20"
                      fill="currentColor"
                    >
                      <path
                        fillRule="evenodd"
                        d="M10 18a8 8 0 100-16 8 8 0 000 16zM9.555 7.168A1 1 0 008 8v4a1 1 0 001.555.832l3-2a1 1 0 000-1.664l-3-2z"
                        clipRule="evenodd"
                      />
                    </svg>
                  </div>
                  <span className="absolute bottom-0.5 left-0.5 text-[9px] text-white/70 bg-black/60 px-1 rounded">
                    {img.name?.split('.').pop()?.toUpperCase()}
                  </span>
                </div>
              ) : img.type === 'file' ? (
                <div className="h-16 max-w-[140px] px-2 rounded-lg border border-gray-700 bg-gray-800 flex items-center gap-2">
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    className="h-8 w-8 flex-shrink-0 text-gray-400"
                    viewBox="0 0 20 20"
                    fill="currentColor"
                  >
                    <path
                      fillRule="evenodd"
                      d="M4 4a2 2 0 012-2h4.586A2 2 0 0112 2.586L15.414 6A2 2 0 0116 7.414V16a2 2 0 01-2 2H6a2 2 0 01-2-2V4zm2 6a1 1 0 011-1h6a1 1 0 110 2H7a1 1 0 01-1-1zm1 3a1 1 0 100 2h6a1 1 0 100-2H7z"
                      clipRule="evenodd"
                    />
                  </svg>
                  <span className="text-[11px] text-gray-300 truncate" title={img.name}>
                    {img.name}
                  </span>
                </div>
              ) : (
                <img
                  src={img.dataUrl}
                  alt={img.name}
                  className="h-16 w-16 object-cover rounded-lg border border-gray-700"
                />
              )}
              <button
                onClick={() => removeImage(img.id)}
                className="absolute -top-1.5 -right-1.5 w-5 h-5 bg-red-600 rounded-full flex items-center justify-center text-white text-xs opacity-0 group-hover:opacity-100 transition-opacity hover:bg-red-500"
              >
                x
              </button>
            </div>
          ))}
        </div>
      )}

      {toolbarStart ? (
        <div className="flex items-center gap-2 mb-2 min-w-0" data-testid="composer-toolbar-start">
          {toolbarStart}
        </div>
      ) : null}

      <div className="flex w-full min-w-0 items-end gap-2 md:gap-3 mx-auto relative">
        {refPicker.popup}
        {codeRefPicker.popup}
        {/* Slash-command autocomplete popup */}
        {slashQuery !== null && filteredSkills.length > 0 && (
          <div
            {...workbenchOverlay}
            ref={popupRef}
            className="absolute bottom-full mb-1 left-0 w-80 bg-gray-800 border border-gray-700 rounded-lg shadow-xl overflow-hidden z-10 max-h-64 overflow-y-auto"
          >
            <div className="px-3 py-1.5 text-[11px] text-gray-500 border-b border-gray-700 flex items-center gap-1.5">
              <svg
                className="w-3 h-3 flex-shrink-0"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M13 10V3L4 14h7v7l9-11h-7z" />
              </svg>
              Skills
              <span className="ml-auto text-gray-600">
                <kbd className="text-[10px]">&uarr;&darr;</kbd> navigate
                <span className="mx-1">&middot;</span>
                <kbd className="text-[10px]">Tab</kbd> select
              </span>
            </div>
            {filteredSkills.map((skill: any, i: any) => (
              <button
                key={skill.id}
                data-active={i === slashIndex}
                onMouseDown={(e: any) => {
                  e.preventDefault(); // prevent textarea blur
                  insertSkill(skill.id);
                }}
                onMouseEnter={() => setSlashIndex(i)}
                className={`w-full text-left px-3 py-2 flex items-start gap-2 text-sm transition-colors ${
                  i === slashIndex
                    ? 'bg-blue-600/25 text-white'
                    : 'text-gray-300 hover:bg-gray-700/50'
                }`}
              >
                <span className="text-gray-500 font-mono flex-shrink-0 text-xs mt-0.5">/</span>
                <div className="min-w-0">
                  <span className="font-medium">{skill.name || skill.id}</span>
                  {skill.description && (
                    <p className="text-xs text-gray-500 mt-0.5 line-clamp-1">{skill.description}</p>
                  )}
                </div>
              </button>
            ))}
          </div>
        )}

        {mentionQuery !== null && mentionItems.length > 0 && (
          <div
            {...workbenchOverlay}
            ref={mentionPopupRef}
            data-testid="mention-popup"
            className="absolute bottom-full mb-1 left-0 w-72 max-h-72 overflow-y-auto bg-gray-800 border border-gray-700 rounded-lg shadow-xl z-10"
          >
            <div className="px-2 py-1.5 text-xs text-gray-500 border-b border-gray-700">
              {mentionAgents.length > 0 && mentionRules.length > 0
                ? 'Agents and rules'
                : mentionAgents.length > 0
                  ? 'Agents'
                  : 'Rules'}
              : type to filter, ↑↓ navigate, Enter to select
            </div>
            {mentionItems.map((item, i) =>
              item.type === 'agent' ? (
                <button
                  key={`agent:${item.agent.participantId || item.agent.id}`}
                  onMouseDown={(e: any) => {
                    e.preventDefault();
                    insertMention(item.agent.name);
                  }}
                  onMouseEnter={() => setMentionIndex(i)}
                  className={`w-full text-left px-3 py-2 flex items-center gap-2.5 text-sm transition-colors ${
                    i === mentionIndex
                      ? 'bg-blue-600/30 text-white'
                      : 'text-gray-300 hover:bg-gray-700/50'
                  }`}
                >
                  <span
                    className="w-3 h-3 rounded-full flex-shrink-0"
                    style={{ backgroundColor: item.agent.color }}
                  />
                  <span className="font-medium">{item.agent.name}</span>
                </button>
              ) : (
                <button
                  key={`rule:${item.rule.name}`}
                  data-rule={item.rule.name}
                  onMouseDown={(e: any) => {
                    e.preventDefault();
                    insertRuleMention(item.rule.name);
                  }}
                  onMouseEnter={() => setMentionIndex(i)}
                  className={`w-full text-left px-3 py-2 flex items-start gap-2 text-sm transition-colors ${
                    i === mentionIndex
                      ? 'bg-blue-600/30 text-white'
                      : 'text-gray-300 hover:bg-gray-700/50'
                  }`}
                >
                  <ScrollText size={14} className="mt-0.5 shrink-0 text-gray-400" aria-hidden />
                  <div className="min-w-0">
                    <span className="font-medium break-all">{item.rule.name}</span>
                    {item.rule.description && (
                      <p className="text-xs text-gray-500 mt-0.5 line-clamp-1">
                        {item.rule.description}
                      </p>
                    )}
                  </div>
                </button>
              ),
            )}
          </div>
        )}

        {/* Image attach button */}
        <button
          onClick={() => fileInputRef.current?.click()}
          disabled={(disabled && !processingAllowsInput) || editingQueuedMessage}
          className="px-2 py-3 text-gray-400 hover:text-gray-200 transition-colors disabled:opacity-30"
          title={
            editingQueuedMessage
              ? 'Attachments are not supported when editing a queued message'
              : 'Attach file, image, or video (or paste/drop)'
          }
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            className="h-5 w-5"
            viewBox="0 0 20 20"
            fill="currentColor"
          >
            <path
              fillRule="evenodd"
              d="M4 3a2 2 0 00-2 2v10a2 2 0 002 2h12a2 2 0 002-2V5a2 2 0 00-2-2H4zm12 12H4l4-8 3 6 2-4 3 6z"
              clipRule="evenodd"
            />
          </svg>
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept="*/*"
          multiple
          className="hidden"
          onChange={handleFileSelect}
        />

        {/* Mic / voice transcription button */}
        <button
          type="button"
          onClick={handleMicClick}
          disabled={micDisabled}
          aria-label={
            isTranscribing
              ? 'Transcribing audio'
              : isRecording
                ? 'Stop recording'
                : 'Start voice input'
          }
          aria-pressed={isRecording}
          title={
            isTranscribing
              ? 'Transcribing...'
              : isRecording
                ? `Stop recording (tap or ${micShortcutLabel})`
                : `Voice input (tap or ${micShortcutLabel} to toggle)`
          }
          className={`px-2 py-3 transition-colors disabled:opacity-30 ${
            isRecording
              ? 'text-red-400 hover:text-red-300 animate-pulse'
              : isTranscribing
                ? 'text-gray-500'
                : 'text-gray-400 hover:text-gray-200'
          }`}
        >
          {isTranscribing ? (
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="h-5 w-5 animate-spin"
              fill="none"
              viewBox="0 0 24 24"
            >
              <circle
                className="opacity-25"
                cx="12"
                cy="12"
                r="10"
                stroke="currentColor"
                strokeWidth="4"
              />
              <path
                className="opacity-75"
                fill="currentColor"
                d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"
              />
            </svg>
          ) : isRecording ? (
            // Solid square = stop
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="h-5 w-5"
              viewBox="0 0 20 20"
              fill="currentColor"
            >
              <rect x="5" y="5" width="10" height="10" rx="1.5" />
            </svg>
          ) : (
            // Microphone
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="h-5 w-5"
              viewBox="0 0 20 20"
              fill="currentColor"
            >
              <path d="M7 4a3 3 0 016 0v5a3 3 0 11-6 0V4z" />
              <path d="M5.5 9.5a.75.75 0 011.5 0 3 3 0 006 0 .75.75 0 011.5 0 4.5 4.5 0 01-3.75 4.436V16h2.25a.75.75 0 010 1.5h-6a.75.75 0 010-1.5h2.25v-2.064A4.5 4.5 0 015.5 9.5z" />
            </svg>
          )}
        </button>

        <textarea
          ref={textareaRef}
          data-message-composer
          value={value}
          onChange={handleInputChange}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onSelect={(e: any) => {
            refPicker.refresh(e.currentTarget.value, e.currentTarget.selectionStart);
            codeRefPicker.refresh(e.currentTarget.value, e.currentTarget.selectionStart);
          }}
          onBlur={() => {
            setTimeout(closeSlash, 150);
            refPicker.close();
            codeRefPicker.close();
          }}
          placeholder={
            disabledReason
              ? disabledReason
              : disabled
                ? 'Waiting...'
                : composerPlaceholder
                  ? composerPlaceholder
                  : consultMode
                    ? window.innerWidth < 640
                      ? 'Ask a question...'
                      : 'Consult on Agent Hub: board, wiki, workflows…'
                    : window.innerWidth < 640
                      ? 'Message...'
                      : 'Type a message... (# to tag a card or PR, paste or drop files)'
          }
          disabled={disabled && !processingAllowsInput}
          rows={1}
          className="min-w-0 flex-1 bg-gray-800 border border-gray-700 rounded-xl px-4 py-3 text-gray-100 placeholder-gray-500 resize-none focus:outline-none focus:border-gray-600 disabled:opacity-50 transition-colors"
        />
        {isProcessing && (
          <button
            onClick={onCancel}
            className="px-3 py-3 rounded-xl font-medium text-white bg-red-600 hover:bg-red-500 transition-all active:scale-95"
            title="Cancel (Esc)"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="h-5 w-5"
              viewBox="0 0 20 20"
              fill="currentColor"
            >
              <path
                fillRule="evenodd"
                d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z"
                clipRule="evenodd"
              />
            </svg>
          </button>
        )}
        {isProcessing && value.trim() ? (
          /* During processing with text: expose both Interrupt (explicit) and Queue (Enter default) */
          <>
            <button
              onClick={() => handleSubmit({ interrupt: true })}
              disabled={disabled}
              className="px-3 py-3 rounded-xl font-medium text-white bg-amber-600 hover:bg-amber-500 transition-all active:scale-95"
              title="Interrupt agent and send this message now"
              aria-label="Interrupt agent and send now"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                className="h-5 w-5"
                viewBox="0 0 24 24"
                fill="currentColor"
              >
                <path d="M13 10V3L4 14h7v7l9-11h-7z" />
              </svg>
            </button>
            <button
              onClick={() => handleSubmit()}
              disabled={disabled}
              className="px-4 py-3 rounded-xl font-medium text-white transition-all hover:brightness-110 active:scale-95 flex items-center gap-1.5"
              style={{
                backgroundColor: disabled ? 'rgb(var(--ah-gray-600))' : agentColor || '#4F46E5',
              }}
              title="Queue message to send after agent finishes (Enter)"
              aria-label="Queue message"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                className="h-5 w-5"
                viewBox="0 0 20 20"
                fill="currentColor"
              >
                <path d="M10.894 2.553a1 1 0 00-1.788 0l-7 14a1 1 0 001.169 1.409l5-1.429A1 1 0 009 15.571V11a1 1 0 112 0v4.571a1 1 0 00.725.962l5 1.428a1 1 0 001.17-1.408l-7-14z" />
              </svg>
              {queueLength > 0 && (
                <span className="text-xs bg-white/20 rounded-full px-1.5">{queueLength}</span>
              )}
            </button>
          </>
        ) : (
          <button
            onClick={() => handleSubmit()}
            disabled={disabled || (!value.trim() && images.length === 0)}
            className="px-4 py-3 rounded-xl font-medium text-white transition-all disabled:opacity-30 disabled:cursor-not-allowed hover:brightness-110 active:scale-95"
            style={{
              backgroundColor: disabled ? 'rgb(var(--ah-gray-600))' : agentColor || '#4F46E5',
            }}
            title={isProcessing ? 'Send (will be queued)' : 'Send'}
          >
            {isProcessing ? (
              <div className="flex items-center gap-1.5">
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className="h-5 w-5"
                  viewBox="0 0 20 20"
                  fill="currentColor"
                >
                  <path d="M10.894 2.553a1 1 0 00-1.788 0l-7 14a1 1 0 001.169 1.409l5-1.429A1 1 0 009 15.571V11a1 1 0 112 0v4.571a1 1 0 00.725.962l5 1.428a1 1 0 001.17-1.408l-7-14z" />
                </svg>
                {queueLength > 0 && (
                  <span className="text-xs bg-white/20 rounded-full px-1.5">{queueLength}</span>
                )}
              </div>
            ) : (
              <svg
                xmlns="http://www.w3.org/2000/svg"
                className="h-5 w-5"
                viewBox="0 0 20 20"
                fill="currentColor"
              >
                <path d="M10.894 2.553a1 1 0 00-1.788 0l-7 14a1 1 0 001.169 1.409l5-1.429A1 1 0 009 15.571V11a1 1 0 112 0v4.571a1 1 0 00.725.962l5 1.428a1 1 0 001.17-1.408l-7-14z" />
              </svg>
            )}
          </button>
        )}
      </div>
      {statusNote && !disabledReason && (
        <div className="mt-1.5 px-1 text-[11px] text-gray-500" data-testid="composer-status-note">
          {statusNote}
        </div>
      )}

      {/* Drag overlay hint */}
      {dragOver && (
        <div
          {...workbenchOverlay}
          className="absolute inset-0 flex items-center justify-center bg-blue-900/30 rounded-lg pointer-events-none z-10"
        >
          <div className="text-blue-300 font-medium text-lg">Drop image here</div>
        </div>
      )}
    </div>
  );
}

export default forwardRef(MessageInput);

import React, { useState, useEffect, useMemo, useCallback, useContext, useRef } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  FlatList,
  ScrollView,
  StyleSheet,
  ActivityIndicator,
  Image,
  Linking,
  Alert,
  Modal,
  TextInput,
  Switch,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useApp } from '../context/AppContext';
import { api } from '../utils/api';
import { colors } from '../theme/colors';
import { relativeTime } from '../utils/time';
import {
  sortTickets,
  resolveReplayUrl,
  resolveUploadUrl,
  performTicketDelete,
  performTicketLink,
  performTicketConvert,
  freshLinkTargetOptions,
  releaseStateLabel,
  mergeTicketDetail,
} from '../utils/supportTickets';
import { SidebarContext } from '../context/SidebarContext';
import {
  CARD_FILED_BY_HUB_LABEL,
  cardFiledByHub,
  convertedCardId,
  convertedCardLabel,
} from '@shared/utils/convertedCardLabel';
import { computeOptimisticVote, sortVotingItems } from '@shared/utils/voting';
import { getVoterKey } from '../utils/voterKey';
import { isAdminPlus } from '../utils/auth';
import VotingScaffolderModal from './VotingScaffolderModal';
import SupportTicketAttachments from '../components/SupportTicketAttachments';
import { serverAssetSource } from '../utils/config';
const SEVERITY_COLOR: Record<string, any> = {
  critical: colors.red500,
  high: colors.rose400,
  medium: colors.amber400,
  low: colors.gray500,
};
const SEVERITY_OPTIONS = [
  { key: 'critical', label: 'Critical' },
  { key: 'high', label: 'High' },
  { key: 'medium', label: 'Medium' },
  { key: 'low', label: 'Low' },
];
const TYPE_LABEL: Record<string, any> = {
  bug: 'Bug',
  feature_request: 'Feature request',
  question: 'Question',
  incident: 'Incident',
  other: 'Other',
};
// Human label per lifecycle status (closed reads as "Done").
const STATUS_LABEL: Record<string, any> = {
  new: 'New',
  investigating: 'Investigating',
  converted: 'Converted',
  closed: 'Done',
  duplicate: 'Duplicate',
  wont_do: "Won't do",
};
const ALL_STATUSES = ['new', 'investigating', 'converted', 'closed', 'duplicate', 'wont_do'];
// Filter groups. Default ("Open") shows the working states only; terminal
// states are retained but hidden until their filter is selected.
const STATUS_FILTERS = [
  { key: 'open', label: 'Open', statuses: ['new', 'investigating'] },
  { key: 'done', label: 'Done', statuses: ['converted', 'closed'] },
  { key: 'duplicate', label: 'Duplicate', statuses: ['duplicate'] },
  { key: 'wont_do', label: "Won't do", statuses: ['wont_do'] },
  { key: 'all', label: 'All', statuses: ALL_STATUSES },
];
const TYPE_FILTERS = [
  { key: 'all', label: 'All types' },
  { key: 'bug', label: 'Bug' },
  { key: 'feature_request', label: 'Feature' },
  { key: 'question', label: 'Question' },
  { key: 'incident', label: 'Incident' },
  { key: 'other', label: 'Other' },
];
const TYPE_OPTIONS = TYPE_FILTERS.filter((f: any) => f.key !== 'all');
// Approval buckets for the Issues queue, shown only when the project's voting/
// approval system is on. Defaults to "approved" — the classic gated view. The
// UI label "Rejected" maps to the server's `denied` value.
const APPROVAL_FILTERS = [
  { key: 'approved', label: 'Approved' },
  { key: 'pending', label: 'Pending' },
  { key: 'denied', label: 'Rejected' },
];
// Queue ordering toggle. "Priority" (default) sorts severity-first then newest;
// "Date" ignores severity and orders purely by creation date (newest first).
const SORT_MODES = [
  { key: 'priority', label: 'Priority' },
  { key: 'date', label: 'Date' },
];
function pickMainDevAgent(agents: any[]) {
  const active = (agent: any) => agent?.active !== false;
  return (
    agents.find((agent: any) => active(agent) && agent.role === 'lead') ||
    agents.find((agent: any) => active(agent) && agent.role === 'dev') ||
    agents.find(
      (agent: any) =>
        active(agent) &&
        agent.role !== 'docs' &&
        agent.role !== 'reviewer' &&
        agent.role !== 'skill-builder' &&
        agent.role !== 'product' &&
        agent.role !== 'outreach',
    ) ||
    null
  );
}
function reporterText(ticket: any) {
  const parts = [ticket.reporter, ticket.reporter_email].filter(Boolean);
  return parts.length ? `Reported by ${parts.join(' · ')}` : '';
}
function notificationRecipientLabel(notification: any) {
  if (notification?.recipient_type === 'reporter') return 'Reporter';
  if (notification?.recipient_type === 'release_digest') return 'Release digest';
  return String(notification?.recipient_type || notification?.notification_type || 'Recipient');
}
function notificationStatusLabel(notification: any) {
  return String(notification?.status || 'pending').replaceAll('_', ' ');
}
function TicketCard({
  item,
  projectId,
  onOpenReplay,
  onDeleted,
  onPress,
  onSetStatus,
  onWontDo,
  onReclassify,
  onReRate,
  onConverted,
  onOpenCard,
  agents = [],
}: any) {
  const severityColor = SEVERITY_COLOR[item.severity] || colors.gray500;
  const title = item.subject?.trim() || item.body?.trim() || '(no subject)';
  const hasReplay = item.type === 'bug' && item.replay_ref;
  const screenshotUrl = resolveUploadUrl(item.screenshot_ref);
  const isConverted = item.status === 'converted' || !!item.converted_card_id;
  const isUnread = !item.read_at;
  const reporterLabel = reporterText(item);
  const releaseLabel = releaseStateLabel(item.release_state);
  const [converting, setConverting] = useState(false);
  const [convertError, setConvertError] = useState<any>(null);
  // Tri-state auto-merge: only send an explicit preference once the user
  // toggles the switch. Untouched → omit so the server uses the project default
  // (per the API contract) instead of stamping an explicit `false`.
  const [convertAutoMerge, setConvertAutoMerge] = useState(false);
  const [convertAutoMergeTouched, setConvertAutoMergeTouched] = useState(false);
  const [convertComment, setConvertComment] = useState('');
  // Optional agent to assign the new card to at convert time ('' = none).
  const [convertAgentId, setConvertAgentId] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<any>(null);
  // Link-to-existing-card state (the sibling of convert). The picker searches
  // cards and sessions server-side once the operator opens it.
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkQuery, setLinkQuery] = useState('');
  const [linkResults, setLinkResults] = useState<any>(null);
  const [linkTarget, setLinkTarget] = useState<{ kind: 'card' | 'session'; id: string } | null>(
    null,
  );
  const [linkComment, setLinkComment] = useState('');
  const [linking, setLinking] = useState(false);
  const [linkError, setLinkError] = useState<any>(null);
  useEffect(() => {
    if (!linkOpen) return;
    let cancelled = false;
    const handle = setTimeout(() => {
      setLinkError(null);
      api
        .searchSupportTicketLinkTargets(projectId, linkQuery)
        .then((res: any) => {
          if (!cancelled) setLinkResults({ query: linkQuery, targets: res });
        })
        .catch((err: any) => {
          if (!cancelled) setLinkError(err?.message || 'Search failed');
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [linkOpen, linkQuery, projectId]);
  // Only results produced by the current query are pickable; stale rows from a
  // previous query are hidden while the replacement search is in flight.
  const linkResultsFresh = linkResults !== null && linkResults.query === linkQuery;
  const linkOptions = useMemo(
    () => freshLinkTargetOptions(linkResults, linkQuery),
    [linkResults, linkQuery],
  );
  const handleOpenLink = () => setLinkOpen(true);
  const handleLink = async () => {
    if (linking || !linkTarget) return;
    // Local-state update on success + error handling lives in a pure,
    // unit-tested helper (performTicketLink in utils/supportTickets) so the
    // "flip the ticket to converted without waiting on the WebSocket echo"
    // behavior can't silently regress.
    await performTicketLink({
      projectId,
      ticketId: item.id,
      ...(linkTarget.kind === 'session' ? { sessionId: linkTarget.id } : { cardId: linkTarget.id }),
      comment: linkComment.trim() || undefined,
      item,
      linkCard: api.linkSupportTicketToCard,
      setLinking,
      setLinkError,
      onConverted,
    });
  };
  const handleConvert = async () => {
    if (converting || isConverted) return;
    await performTicketConvert({
      projectId,
      ticketId: item.id,
      agentId: convertAgentId || undefined,
      autoMerge: convertAutoMergeTouched ? convertAutoMerge : undefined,
      comment: convertComment,
      item,
      convertTicket: api.convertSupportTicketToCard,
      assignCard: api.assignCard,
      setConverting,
      setConvertError,
      onConverted,
      onOpenCard,
      notify: (msg: string) => Alert.alert('Customer Support', msg),
    });
  };
  const performDelete = async () => {
    if (deleting) return;
    // Optimistic-removal + error handling lives in a pure, unit-tested helper
    // (performTicketDelete in utils/supportTickets) so the success/failure
    // state transitions can't silently regress.
    await performTicketDelete({
      projectId,
      ticketId: item.id,
      deleteTicket: api.deleteSupportTicket,
      setDeleting,
      setDeleteError,
      onDeleted,
    });
  };
  const handleDelete = () => {
    if (deleting) return;
    Alert.alert('Delete support ticket?', 'This permanently removes the ticket.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: performDelete },
    ]);
  };
  return (
    <TouchableOpacity
      activeOpacity={0.7}
      onPress={() => onPress?.(item)}
      testID="support-ticket-card"
      accessibilityState={{ selected: !isUnread }}
      style={[styles.card, isUnread && styles.cardUnread]}
    >
      <View style={styles.badgeRow}>
        {isUnread ? <View testID="unread-dot" style={styles.unreadDot} /> : null}
        <View style={[styles.severityBadge, { borderColor: severityColor }]}>
          <Text style={[styles.severityText, { color: severityColor }]}>{item.severity}</Text>
        </View>
        <View style={styles.typeBadge}>
          <Text style={styles.typeText}>{TYPE_LABEL[item.type] || 'Other'}</Text>
        </View>
        <View style={styles.statusBadge}>
          <Text style={styles.statusText}>{STATUS_LABEL[item.status] || item.status}</Text>
        </View>
        {releaseLabel ? (
          <View style={styles.releaseBadge}>
            <Text style={styles.releaseText}>{releaseLabel}</Text>
          </View>
        ) : null}
        <Text style={styles.time}>{relativeTime(item.created_at)}</Text>
      </View>

      <Text style={[styles.cardTitle, isUnread && styles.cardTitleUnread]} numberOfLines={2}>
        {title}
      </Text>

      {item.subject?.trim() && item.body?.trim() ? (
        <Text style={styles.cardBody} numberOfLines={3}>
          {item.body}
        </Text>
      ) : null}

      {reporterLabel ? <Text style={styles.reporter}>{reporterLabel}</Text> : null}

      {item.status === 'wont_do' && item.wont_do_reason ? (
        <View style={styles.wontDoBox} testID="wont-do-reason">
          <Text style={styles.wontDoLabel}>Won&apos;t do</Text>
          <Text style={styles.wontDoText}>{item.wont_do_reason}</Text>
        </View>
      ) : null}

      {item.ai_summary ? (
        <View style={styles.aiBox}>
          <Text style={styles.aiLabel}>AI investigation</Text>
          <Text style={styles.aiText}>{item.ai_summary}</Text>
        </View>
      ) : null}

      {screenshotUrl ? (
        <TouchableOpacity
          onPress={() => Linking.openURL(screenshotUrl).catch(() => {})}
          testID="ticket-screenshot"
        >
          <Image
            source={serverAssetSource(screenshotUrl)}
            style={styles.screenshot}
            resizeMode="contain"
          />
        </TouchableOpacity>
      ) : null}

      {hasReplay ? (
        <TouchableOpacity onPress={() => onOpenReplay(item.replay_ref)}>
          <Text style={styles.replayLink}>{'▶'} View session replay</Text>
        </TouchableOpacity>
      ) : null}

      {!isConverted ? (
        <View style={styles.convertOptions}>
          {agents.length > 0 ? (
            <View style={styles.assignAgentRow} testID="convert-assign-agent">
              <Text style={styles.autoMergeLabel}>Assign</Text>
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                {[{ id: '', name: 'No agent' }, ...agents].map((a: any) => {
                  const active = convertAgentId === a.id;
                  return (
                    <TouchableOpacity
                      key={a.id || 'none'}
                      testID={`convert-assign-agent-${a.id || 'none'}`}
                      accessibilityState={{ selected: active }}
                      disabled={converting}
                      onPress={() => setConvertAgentId(a.id)}
                      style={[styles.assignAgentChip, active && styles.assignAgentChipActive]}
                    >
                      <Text
                        style={[
                          styles.assignAgentChipText,
                          active && styles.assignAgentChipTextActive,
                        ]}
                        numberOfLines={1}
                      >
                        {a.name || a.id}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>
            </View>
          ) : null}
          <View style={styles.autoMergeRow}>
            <Text style={styles.autoMergeLabel}>Auto-merge</Text>
            <Switch
              value={convertAutoMerge}
              onValueChange={(v: any) => {
                setConvertAutoMerge(v);
                setConvertAutoMergeTouched(true);
              }}
              disabled={converting}
              testID="convert-auto-merge"
            />
          </View>
          <TextInput
            style={styles.convertComment}
            value={convertComment}
            onChangeText={setConvertComment}
            placeholder="Comments / instructions (optional)"
            placeholderTextColor={colors.gray500}
            editable={!converting}
            multiline
            maxLength={4000}
            testID="convert-comment"
          />
        </View>
      ) : null}

      {!isConverted && linkOpen ? (
        <View style={styles.linkOptions} testID="link-card-picker">
          <Text style={styles.linkLabel}>Link to a card or session</Text>
          <TextInput
            style={styles.convertComment}
            value={linkQuery}
            onChangeText={(t) => {
              setLinkQuery(t);
              setLinkTarget(null);
            }}
            placeholder="Search cards or sessions (#123, title)"
            placeholderTextColor={colors.gray500}
            editable={!linking}
            autoCorrect={false}
            autoCapitalize="none"
            testID="link-target-search"
          />
          <ScrollView style={styles.linkCardList} nestedScrollEnabled>
            {linkOptions.map((o) => {
              const active = linkTarget?.kind === o.kind && linkTarget.id === o.id;
              return (
                <TouchableOpacity
                  key={`${o.kind}:${o.id}`}
                  testID={`link-target-option-${o.kind}-${o.id}`}
                  onPress={() => setLinkTarget({ kind: o.kind, id: o.id })}
                  style={[styles.linkCardOption, active && styles.linkCardOptionActive]}
                >
                  <Text
                    style={[styles.linkCardOptionText, active && styles.linkCardOptionTextActive]}
                    numberOfLines={1}
                  >
                    {o.kind === 'session' ? 'Session · ' : ''}
                    {o.label}
                  </Text>
                  {o.detail ? (
                    <Text style={styles.linkHint} numberOfLines={1}>
                      {o.detail}
                    </Text>
                  ) : null}
                </TouchableOpacity>
              );
            })}
            {!linkResultsFresh && !linkError ? (
              <Text style={styles.linkHint}>Searching…</Text>
            ) : null}
            {linkResultsFresh && !linkError && !linkOptions.length ? (
              <Text style={styles.linkHint}>No matching cards or sessions.</Text>
            ) : null}
          </ScrollView>
          <TextInput
            style={styles.convertComment}
            value={linkComment}
            onChangeText={setLinkComment}
            placeholder="Note for the card (optional)"
            placeholderTextColor={colors.gray500}
            editable={!linking}
            multiline
            maxLength={4000}
            testID="link-card-comment"
          />
          {linkError ? <Text style={styles.convertErrorText}>{linkError}</Text> : null}
        </View>
      ) : null}

      <View style={styles.actionRow}>
        {isConverted ? (
          <Text
            style={styles.convertedText}
            testID="converted-card-label"
            onPress={item.converted_card ? () => onOpenCard?.(convertedCardId(item)) : undefined}
          >
            {'✓'} Converted to {convertedCardLabel(item) ?? 'card'}
            {cardFiledByHub(item) ? ` (${CARD_FILED_BY_HUB_LABEL})` : ''}
          </Text>
        ) : (
          <TouchableOpacity
            onPress={handleConvert}
            disabled={converting}
            style={[styles.convertButton, converting && styles.convertButtonDisabled]}
          >
            <Text style={styles.convertButtonText}>
              {converting
                ? 'Converting…'
                : convertAgentId
                  ? '▤ Convert & assign'
                  : '▤ Convert to card'}
            </Text>
          </TouchableOpacity>
        )}
        {!isConverted ? (
          linkOpen ? (
            <TouchableOpacity
              onPress={handleLink}
              disabled={linking || !linkTarget}
              style={[
                styles.convertButton,
                (linking || !linkTarget) && styles.convertButtonDisabled,
              ]}
              testID="link-card-submit"
            >
              <Text style={styles.convertButtonText}>{linking ? 'Linking…' : '🔗 Link'}</Text>
            </TouchableOpacity>
          ) : (
            <TouchableOpacity
              onPress={handleOpenLink}
              style={styles.convertButton}
              testID="link-card-open"
            >
              <Text style={styles.convertButtonText}>🔗 Link to card</Text>
            </TouchableOpacity>
          )
        ) : null}
        <TouchableOpacity
          onPress={handleDelete}
          disabled={deleting}
          style={[styles.deleteButton, deleting && styles.convertButtonDisabled]}
        >
          <Text style={styles.deleteButtonText}>{deleting ? 'Deleting…' : 'Delete'}</Text>
        </TouchableOpacity>
        {convertError ? <Text style={styles.convertErrorText}>{convertError}</Text> : null}
        {deleteError ? <Text style={styles.convertErrorText}>{deleteError}</Text> : null}
      </View>

      {item.status !== 'converted' || cardFiledByHub(item) ? (
        <View style={styles.statusActionRow}>
          <TouchableOpacity
            testID="reclassify-ticket"
            onPress={() => onReclassify?.(item)}
            style={styles.statusActionButton}
          >
            <Text style={styles.statusActionText}>Reclassify</Text>
          </TouchableOpacity>
          <TouchableOpacity
            testID="re-rate-ticket"
            onPress={() => onReRate?.(item)}
            style={styles.statusActionButton}
          >
            <Text style={styles.statusActionText}>Severity</Text>
          </TouchableOpacity>
          {[
            { value: 'closed', label: 'Done' },
            { value: 'duplicate', label: 'Duplicate' },
            { value: 'wont_do', label: "Won't do" },
          ].map((s: any) => {
            const active = item.status === s.value;
            return (
              <TouchableOpacity
                key={s.value}
                testID={`status-action-${s.value}`}
                onPress={() =>
                  s.value === 'wont_do' ? onWontDo?.(item) : onSetStatus?.(item, s.value)
                }
                style={[styles.statusActionButton, active && styles.statusActionButtonActive]}
              >
                <Text style={[styles.statusActionText, active && styles.statusActionTextActive]}>
                  {s.label}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
      ) : null}
    </TouchableOpacity>
  );
}

function TicketInvestigationControl({ projectId, ticket, agents, onUpdated }: any) {
  const mainDevAgent = pickMainDevAgent(agents || []);
  const [running, setRunning] = useState(false);
  if (!mainDevAgent) return null;
  const run = async () => {
    if (running) return;
    setRunning(true);
    try {
      const response = await api.runSupportTicketInvestigation(projectId, ticket.id);
      if (response?.ticket) onUpdated?.(response.ticket);
      Alert.alert('Customer Support', `AI investigation queued with ${mainDevAgent.name}`);
    } catch (err: any) {
      Alert.alert('Investigation failed', err?.message || 'Could not start AI investigation');
    } finally {
      setRunning(false);
    }
  };
  return (
    <View style={styles.investigationBox} testID="ticket-investigation-control">
      <Text style={styles.investigationLabel}>Run AI investigation with {mainDevAgent.name}</Text>
      <View style={styles.investigationRow}>
        <TouchableOpacity
          style={[styles.investigateButton, running && styles.convertButtonDisabled]}
          onPress={run}
          disabled={running}
        >
          <Text style={styles.investigateButtonText}>{running ? 'Queueing…' : 'Run'}</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

// Anonymous comment thread for a support ticket (spec `comment-thread`), mobile
// parity with the web CommentThread. Lists non-hidden comments oldest-first,
// appends with an optional free-text display name, and — since the mobile app is
// the Hub-operator surface — lets an operator hide (soft-delete) any comment.
// Live-reconciles from the support_ticket_comment_created/_deleted events
// surfaced on AppContext's lastSupportTicketEvent.
export function CommentThread({ projectId, ticketId }: any) {
  const { lastSupportTicketEvent } = useApp();
  const [comments, setComments] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<any>(null);
  const [body, setBody] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [hidingId, setHidingId] = useState<any>(null);
  // WS events that arrive WHILE the initial GET is in flight would be clobbered
  // by the fetched snapshot (a stale list that predates them). Buffer them until
  // the fetch resolves, then replay against the fetched rows so a mid-request
  // create/delete survives. `loaded` flips true once the GET settles; after that
  // events apply straight to state.
  const pendingEventsRef = useRef<any[]>([]);
  const loadedRef = useRef(false);

  // Insert without duplicating: the POST/optimistic add and the WS echo can both
  // deliver the same row, so key on id.
  const mergeComment = (incoming: any) => {
    if (!incoming?.id) return;
    setComments((prev: any) =>
      prev.some((c: any) => c.id === incoming.id) ? prev : [...prev, incoming],
    );
  };

  // Apply one buffered/live event to a comment list, returning the next list.
  const applyCommentEvent = (list: any[], ev: any): any[] => {
    if (ev.type === 'support_ticket_comment_created' && ev.comment?.id) {
      return list.some((c: any) => c.id === ev.comment.id) ? list : [...list, ev.comment];
    }
    if (ev.type === 'support_ticket_comment_deleted' && ev.commentId) {
      return list.filter((c: any) => c.id !== ev.commentId);
    }
    return list;
  };

  useEffect(() => {
    let cancelled = false;
    loadedRef.current = false;
    pendingEventsRef.current = [];
    setLoading(true);
    setError(null);
    api
      .getSupportTicketComments(projectId, ticketId)
      .then((data: any) => {
        if (cancelled) return;
        const base = Array.isArray(data) ? data.slice() : [];
        const reconciled = pendingEventsRef.current.reduce(applyCommentEvent, base);
        setComments(reconciled);
      })
      .catch((err: any) => {
        if (!cancelled) setError(err.message || 'Failed to load comments');
      })
      .finally(() => {
        if (cancelled) return;
        loadedRef.current = true;
        pendingEventsRef.current = [];
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, ticketId]);

  // React to the latest comment WS event for this ticket.
  useEffect(() => {
    const d = lastSupportTicketEvent;
    if (!d || d.projectId !== projectId || d.ticketId !== ticketId) return;
    if (d.type !== 'support_ticket_comment_created' && d.type !== 'support_ticket_comment_deleted')
      return;
    // Still loading: buffer the event; the GET's reconcile step replays it.
    if (!loadedRef.current) {
      pendingEventsRef.current.push(d);
      return;
    }
    if (d.type === 'support_ticket_comment_created') {
      mergeComment(d.comment);
    } else if (d.type === 'support_ticket_comment_deleted' && d.commentId) {
      setComments((prev: any) => prev.filter((c: any) => c.id !== d.commentId));
    }
  }, [lastSupportTicketEvent, projectId, ticketId]);

  const submit = async () => {
    const trimmed = body.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    try {
      const created = await api.addSupportTicketComment(projectId, ticketId, {
        body: trimmed,
        displayName: displayName.trim() || undefined,
      });
      mergeComment(created);
      setBody('');
    } catch (err: any) {
      Alert.alert('Could not add comment', err?.message || 'Failed to add comment');
    } finally {
      setSubmitting(false);
    }
  };

  const hide = async (commentId: any) => {
    if (hidingId) return;
    setHidingId(commentId);
    try {
      await api.hideSupportTicketComment(projectId, ticketId, commentId);
      setComments((prev: any) => prev.filter((c: any) => c.id !== commentId));
    } catch (err: any) {
      Alert.alert('Could not remove comment', err?.message || 'Failed to remove comment');
    } finally {
      setHidingId(null);
    }
  };

  return (
    <View style={styles.commentSection} testID="comment-thread">
      <Text style={styles.commentSectionTitle}>
        Comments{comments.length > 0 ? ` (${comments.length})` : ''}
      </Text>
      {loading ? (
        <Text style={styles.commentEmpty}>Loading comments…</Text>
      ) : error ? (
        <Text style={styles.convertErrorText}>{error}</Text>
      ) : comments.length === 0 ? (
        <Text style={styles.commentEmpty}>No comments yet.</Text>
      ) : (
        <View style={styles.commentList}>
          {comments.map((c: any) => (
            <View key={c.id} testID={`comment-row-${c.id}`} style={styles.commentRow}>
              <View style={styles.commentRowMain}>
                <Text style={styles.commentMeta}>
                  {c.display_name?.trim() || 'Anonymous'} · {relativeTime(c.created_at)}
                </Text>
                <Text style={styles.commentBody}>{c.body}</Text>
              </View>
              <TouchableOpacity
                testID={`comment-hide-${c.id}`}
                onPress={() => hide(c.id)}
                disabled={hidingId === c.id}
                style={styles.commentHideButton}
              >
                <Text style={styles.commentHideText}>{hidingId === c.id ? '…' : 'Hide'}</Text>
              </TouchableOpacity>
            </View>
          ))}
        </View>
      )}
      <TextInput
        style={styles.commentNameInput}
        value={displayName}
        onChangeText={setDisplayName}
        placeholder="Name (optional)"
        placeholderTextColor={colors.gray600}
        editable={!submitting}
        maxLength={80}
        testID="comment-display-name"
      />
      <TextInput
        style={styles.commentBodyInput}
        value={body}
        onChangeText={setBody}
        placeholder="Add a comment…"
        placeholderTextColor={colors.gray600}
        editable={!submitting}
        multiline
        maxLength={4000}
        testID="comment-body"
      />
      <TouchableOpacity
        testID="comment-submit"
        onPress={submit}
        disabled={submitting || !body.trim()}
        style={[
          styles.commentSubmitButton,
          (submitting || !body.trim()) && styles.convertButtonDisabled,
        ]}
      >
        <Text style={styles.commentSubmitText}>{submitting ? 'Posting…' : 'Comment'}</Text>
      </TouchableOpacity>
    </View>
  );
}

// A single votable item: an up/score/down vote column beside the reused
// TicketCard, which carries the existing convert / auto-merge / link / delete /
// status action row unchanged. `myVote` highlights the matching arrow. Votes are
// optimistic — applied locally, then reconciled with the server aggregate (and
// the support_ticket_vote_updated WebSocket echo for cross-client sync).
export function VotingItemCard({
  item,
  projectId,
  onVote,
  ticketHandlers = {},
  isAdmin = false,
  onApprove,
  onTogglePause,
}: any) {
  const voting = item.voting || { score: 0, upvotes: 0, downvotes: 0, myVote: null };
  const myVote = voting.myVote;
  const approval = item.approval_status as string | null | undefined;
  // Paused items stay on the feed but can't be voted on (the server 409s).
  const paused = Boolean(item.voting_paused);
  return (
    <View testID="voting-item" style={styles.votingItem}>
      <View style={styles.voteColumn}>
        <TouchableOpacity
          testID={`vote-up-${item.id}`}
          accessibilityState={{ selected: myVote === 1, disabled: paused }}
          disabled={paused}
          onPress={() => onVote(item, 'up')}
          style={[
            styles.voteButton,
            myVote === 1 && styles.voteButtonUpActive,
            paused && styles.voteButtonDisabled,
          ]}
        >
          <Text style={[styles.voteArrow, myVote === 1 && styles.voteArrowUpActive]}>▲</Text>
        </TouchableOpacity>
        <Text testID={`vote-score-${item.id}`} style={styles.voteScore}>
          {Number(voting.score) || 0}
        </Text>
        <TouchableOpacity
          testID={`vote-down-${item.id}`}
          accessibilityState={{ selected: myVote === -1, disabled: paused }}
          disabled={paused}
          onPress={() => onVote(item, 'down')}
          style={[
            styles.voteButton,
            myVote === -1 && styles.voteButtonDownActive,
            paused && styles.voteButtonDisabled,
          ]}
        >
          <Text style={[styles.voteArrow, myVote === -1 && styles.voteArrowDownActive]}>▼</Text>
        </TouchableOpacity>
      </View>
      <View style={styles.votingItemBody}>
        {approval ? (
          <Text testID={`approval-badge-${approval}`} style={styles.approvalBadge}>
            {approval.toUpperCase()}
          </Text>
        ) : null}
        {paused ? (
          <Text testID={`voting-paused-badge-${item.id}`} style={styles.pausedBadge}>
            VOTING PAUSED
          </Text>
        ) : null}
        <TicketCard item={item} projectId={projectId} {...ticketHandlers} />
        {isAdmin && approval ? (
          <View style={styles.approvalRow}>
            <TouchableOpacity
              testID={`approve-${item.id}`}
              disabled={approval === 'approved'}
              onPress={() => onApprove?.(item, 'approved')}
              style={[
                styles.approvalButton,
                approval === 'approved' && styles.approvalButtonDisabled,
              ]}
            >
              <Text style={styles.approveText}>Approve</Text>
            </TouchableOpacity>
            <TouchableOpacity
              testID={`deny-${item.id}`}
              disabled={approval === 'denied'}
              onPress={() => onApprove?.(item, 'denied')}
              style={[
                styles.approvalButton,
                approval === 'denied' && styles.approvalButtonDisabled,
              ]}
            >
              <Text style={styles.denyText}>Deny</Text>
            </TouchableOpacity>
            <TouchableOpacity
              testID={`toggle-pause-${item.id}`}
              accessibilityState={{ selected: paused }}
              onPress={() => onTogglePause?.(item, !paused)}
              style={styles.approvalButton}
            >
              <Text style={styles.pauseText}>{paused ? 'Resume' : 'Pause'}</Text>
            </TouchableOpacity>
          </View>
        ) : null}
      </View>
    </View>
  );
}

// The Voting tab: score-ranked feature requests with anonymous up/down votes.
// Mints a per-device voter token, reconciles live from the
// support_ticket_vote_updated event on AppContext's lastSupportTicketEvent, and
// opens the shared ticket detail (comment thread + operator actions) on tap.
export function VotingTab({ projectId, onOpen, onOpenReplay, ticketHandlers = {} }: any) {
  const { lastSupportTicketEvent } = useApp();
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<any>(null);
  const [voterKey, setVoterKey] = useState<string | null>(null);
  // Per-ticket vote queue: only ONE castVote PUT is in flight per ticket. Rapid
  // presses update `desired`; the in-flight worker resends once the current
  // request settles, so the server processes votes in press order. `base`
  // snapshots the tally at batch start for error revert; `lastGood` holds the
  // newest authoritative aggregate that actually applied.
  const voteQueueRef = useRef<
    Record<string, { desired: 1 | -1 | null; inFlight: boolean; base: any; lastGood: any }>
  >({});

  useEffect(() => {
    let cancelled = false;
    getVoterKey()
      .then((key) => {
        if (!cancelled) setVoterKey(key);
      })
      .catch(() => {
        if (!cancelled) setVoterKey('');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (voterKey === null) return; // wait for the voter token to resolve
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .getVotingItems(projectId, voterKey || undefined)
      .then((data: any) => {
        if (!cancelled) setItems(sortVotingItems(Array.isArray(data) ? data : []));
      })
      .catch((err: any) => {
        if (!cancelled) setError(err.message || 'Failed to load feature requests');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, voterKey]);

  // Patch a single item's tally in place, then re-sort so a score change bumps
  // the row to its new rank without a refetch.
  const patchTally = (ticketId: any, patch: any) => {
    setItems((prev: any) =>
      sortVotingItems(
        prev.map((it: any) =>
          it.id === ticketId ? { ...it, voting: { ...it.voting, ...patch } } : it,
        ),
      ),
    );
  };

  // Live reconcile from the latest WS event: vote aggregate (keep our myVote),
  // ticket delete/convert removal.
  useEffect(() => {
    const d = lastSupportTicketEvent;
    if (!d || d.projectId !== projectId) return;
    if (d.type === 'support_ticket_vote_updated' && d.ticketId) {
      patchTally(d.ticketId, {
        score: Number(d.score) || 0,
        upvotes: Number(d.upvotes) || 0,
        downvotes: Number(d.downvotes) || 0,
      });
    } else if (d.type === 'support_ticket_deleted' && d.ticketId) {
      setItems((prev: any) => prev.filter((it: any) => it.id !== d.ticketId));
    }
  }, [lastSupportTicketEvent, projectId]);

  const flushVotes = async (ticketId: any) => {
    const st = voteQueueRef.current[ticketId];
    if (!st || st.inFlight) return;
    st.inFlight = true;
    try {
      for (;;) {
        const sentValue = st.desired;
        try {
          const aggregate = await api.castVote(
            projectId,
            ticketId,
            voterKey || undefined,
            sentValue,
          );
          const applied = {
            score: Number(aggregate?.score) || 0,
            upvotes: Number(aggregate?.upvotes) || 0,
            downvotes: Number(aggregate?.downvotes) || 0,
            myVote: aggregate?.myVote === 1 || aggregate?.myVote === -1 ? aggregate.myVote : null,
          };
          st.lastGood = applied;
          // The user moved on while this was in flight — send the newer value
          // next (the server has already applied `sentValue`, so ordering holds).
          if (st.desired !== sentValue) continue;
          patchTally(ticketId, applied);
          break;
        } catch (err: any) {
          // The user changed their vote while this request was in flight: the
          // newer press supersedes this failure, so retry with the latest
          // desired value instead of reverting — otherwise the later action is
          // silently dropped.
          if (st.desired !== sentValue) continue;
          // Nothing newer is pending — trust the server and revert to the last
          // request that DID apply in this batch (authoritative), falling back
          // to the pre-vote snapshot only when nothing succeeded.
          const revertTo = st.lastGood ?? st.base;
          if (revertTo) patchTally(ticketId, revertTo);
          Alert.alert('Could not record your vote', err?.message || 'Failed to record vote');
          break;
        }
      }
    } finally {
      st.inFlight = false;
      st.base = null;
      st.lastGood = null;
    }
  };

  const handleVote = (item: any, direction: 'up' | 'down') => {
    const { value, tally } = computeOptimisticVote(item.voting, direction);
    const existing = voteQueueRef.current[item.id];
    if (existing) {
      existing.desired = value;
    } else {
      voteQueueRef.current[item.id] = {
        desired: value,
        inFlight: false,
        base: null,
        lastGood: null,
      };
    }
    const st = voteQueueRef.current[item.id];
    if (!st.inFlight && !st.base) st.base = { ...item.voting };
    patchTally(item.id, tally);
    void flushVotes(item.id);
  };

  // onDeleted passes an id; onConverted (convert/link) passes the ticket row.
  const removeItem = (ticketOrId: any) => {
    const ticketId = typeof ticketOrId === 'object' ? ticketOrId?.id : ticketOrId;
    setItems((prev: any) => prev.filter((it: any) => it.id !== ticketId));
  };

  // Approve/deny is Admin-only (the server enforces requireRole('Admin')).
  // Denied requests leave the voting feed immediately (matching the server feed
  // filter); approved/pending stay with the row patched in place.
  const isAdmin = isAdminPlus();
  const handleApprove = async (item: any, status: 'approved' | 'denied') => {
    try {
      const updated = await api.setSupportTicketApproval(projectId, item.id, status);
      if (updated.approval_status === 'denied') {
        removeItem(item.id);
        return;
      }
      setItems((prev: any) =>
        sortVotingItems(
          prev.map((it: any) =>
            it.id === item.id
              ? {
                  ...it,
                  approval_status: updated.approval_status,
                  approved_at: updated.approved_at,
                  approved_by: updated.approved_by,
                }
              : it,
          ),
        ),
      );
    } catch (err: any) {
      // Surface the failure — connectivity/authorization/server error — so the
      // admin knows their decision was not saved. The row is left untouched.
      Alert.alert(
        status === 'approved' ? 'Could not approve request' : 'Could not deny request',
        err?.message || 'Failed to update approval',
      );
    }
  };

  // Admin pause/resume voting. Patches voting_paused in place (keeping the
  // tally) so the badge and disabled vote controls update without a refetch.
  const handleTogglePause = async (item: any, paused: boolean) => {
    try {
      const updated = await api.setSupportTicketVotingPause(projectId, item.id, paused);
      setItems((prev: any) =>
        prev.map((it: any) =>
          it.id === item.id ? { ...it, voting_paused: updated.voting_paused } : it,
        ),
      );
    } catch (err: any) {
      Alert.alert(
        paused ? 'Could not pause voting' : 'Could not resume voting',
        err?.message || 'Failed to update voting pause',
      );
    }
  };

  if (loading) {
    return (
      <View style={styles.centerState}>
        <ActivityIndicator size="small" color={colors.gray400} />
      </View>
    );
  }
  if (error) {
    return (
      <View style={styles.centerState}>
        <Text style={styles.errorText}>{error}</Text>
      </View>
    );
  }
  if (items.length === 0) {
    return (
      <View style={styles.centerState}>
        <Text style={styles.emptyTitle}>No feature requests to vote on</Text>
        <Text style={styles.emptyDesc}>Feature requests appear here, most upvoted first.</Text>
      </View>
    );
  }
  // Compose the ticket action-row handlers: the screen supplies status/severity/
  // reclassify/won't-do + open; convert/delete drop the item from the voting
  // feed too (it leaves the score-ranked view once converted/deleted).
  const itemHandlers = {
    ...ticketHandlers,
    onOpenReplay,
    onPress: onOpen,
    onDeleted: removeItem,
    onConverted: removeItem,
  };

  return (
    <FlatList
      data={items}
      keyExtractor={(item: any) => item.id}
      contentContainerStyle={{ padding: 12 }}
      renderItem={({ item }: any) => (
        <VotingItemCard
          item={item}
          projectId={projectId}
          onVote={handleVote}
          ticketHandlers={itemHandlers}
          isAdmin={isAdmin}
          onApprove={handleApprove}
          onTogglePause={handleTogglePause}
        />
      )}
    />
  );
}

export default function CustomerSupportScreen({ route, navigation }: any) {
  const {
    projects,
    agents,
    lastSupportTicketEvent,
    refreshSupportUnreadCount,
    setSupportUnreadCount,
    setActiveAgentId,
    setActiveSessionId,
  } = useApp();
  const { openSidebar } = useContext(SidebarContext);
  const projectId = route?.params?.projectId || projects?.[0]?.id;
  const project = projects?.find((p: any) => p.id === projectId);
  const projectAgents = useMemo(
    () => (agents || []).filter((agent: any) => agent.projectId === projectId),
    [agents, projectId],
  );
  const [tickets, setTickets] = useState<any[]>([]);
  // Which surface is showing: the issue queue or the score-ranked Voting feed.
  // Both live under the Customer Support screen (spec `ui-placement`).
  const [activeTab, setActiveTab] = useState<'issues' | 'voting'>('issues');
  // Voting-tab scaffolder: pick a target app + agent, spawn the seeded
  // `[Voting Setup]` session, then jump into its chat.
  const [launcherOpen, setLauncherOpen] = useState(false);
  // Default to the "Open" group; terminal tickets are retained but hidden.
  const [statusFilter, setStatusFilter] = useState('open');
  const [typeFilter, setTypeFilter] = useState('all');
  // Approval bucket for the Issues queue (only surfaced when voting is on).
  // Defaults to "approved" so the queue matches its classic gated view.
  const [approvalFilter, setApprovalFilter] = useState('approved');
  // Per-project voting/approval system. When ON, the Voting tab appears and the
  // approval filter gates feature requests; OFF (default) means no Voting page
  // and feature requests flow straight into the queue. Seeded from the project
  // record; toggling never touches existing votes/comments.
  const isAdmin = isAdminPlus();
  const [votingEnabled, setVotingEnabled] = useState<boolean>(!!project?.voting?.enabled);
  const [votingSaving, setVotingSaving] = useState(false);
  // Queue ordering: 'priority' (default) sorts severity-first then newest;
  // 'date' ignores severity and sorts purely by creation date (newest first).
  const [sortMode, setSortMode] = useState<'priority' | 'date'>('priority');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<any>(null);
  const [selectedTicket, setSelectedTicket] = useState<any>(null);
  const [retryingNotificationId, setRetryingNotificationId] = useState<any>(null);
  // The ticket whose "won't do" reason is being captured (null = modal closed).
  const [wontDoTicket, setWontDoTicket] = useState<any>(null);
  const [wontDoReason, setWontDoReason] = useState('');
  const [reclassifyTicket, setReclassifyTicket] = useState<any>(null);
  const [severityTicket, setSeverityTicket] = useState<any>(null);
  const activeStatusFilter =
    STATUS_FILTERS.find((f: any) => f.key === statusFilter) || STATUS_FILTERS[0];
  // Monotonic request id so an earlier, slower fetch can't overwrite a newer
  // one's result. This matters when the voting flag flips (the approval bucket
  // sent to the server changes): only the latest request's response is applied.
  const loadSeqRef = useRef(0);
  const load = useCallback(async () => {
    if (!projectId) return;
    const seq = (loadSeqRef.current += 1);
    setLoading(true);
    setError(null);
    try {
      const data = await api.getSupportTickets(
        projectId,
        activeStatusFilter.statuses.join(','),
        typeFilter === 'all' ? undefined : typeFilter,
        votingEnabled ? approvalFilter : undefined,
      );
      if (seq !== loadSeqRef.current) return; // superseded by a newer load
      setTickets(sortTickets(Array.isArray(data) ? data : []));
    } catch (err: any) {
      if (seq !== loadSeqRef.current) return;
      setError(err.message || 'Failed to load support requests');
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [projectId, activeStatusFilter, typeFilter, votingEnabled, approvalFilter]);
  useEffect(() => {
    load();
  }, [load]);
  // Keep the local voting flag in step with the project record (it may load
  // after mount, or change from the settings screen).
  useEffect(() => {
    setVotingEnabled(!!project?.voting?.enabled);
  }, [project?.voting?.enabled]);
  // Turning voting off must not strand the user on a now-hidden Voting tab.
  useEffect(() => {
    if (!votingEnabled && activeTab === 'voting') setActiveTab('issues');
  }, [votingEnabled, activeTab]);
  // Admin-only voting on/off toggle. Backed by the same PATCH /projects field as
  // the settings-screen control. Toggling never deletes votes/comments — it only
  // flips visibility.
  //
  // `votingEnabled` flips only AFTER the PATCH resolves, never optimistically: it
  // drives which approval bucket `load` requests, so flipping it early fires a
  // fetch that races the persistence (reaching the server before the setting
  // changed, returning the wrong rows). Flipping post-persistence re-runs `load`
  // against the confirmed setting, and the loadSeqRef guard drops any earlier
  // in-flight response.
  const toggleVoting = useCallback(async () => {
    if (votingSaving) return;
    const next = !votingEnabled;
    setVotingSaving(true);
    try {
      await api.updateProject(projectId, { voting: { enabled: next } });
      setVotingEnabled(next); // apply only once the server confirms the change
    } catch (err: any) {
      Alert.alert('Could not update voting', err?.message || 'Failed to update voting');
    } finally {
      setVotingSaving(false);
    }
  }, [votingSaving, votingEnabled, projectId]);
  // Seed the drawer's unread badge from the server on mount / project change so
  // it's correct on a cold load; WebSocket unreadCount keeps it live after.
  useEffect(() => {
    if (projectId) refreshSupportUnreadCount(projectId);
  }, [projectId, refreshSupportUnreadCount]);
  // React to live WebSocket events from AppContext
  useEffect(() => {
    if (!lastSupportTicketEvent) return;
    const { type, projectId: evtProjectId, ticket, ticketId } = lastSupportTicketEvent;
    if (evtProjectId !== projectId) return;
    if (type === 'support_ticket_deleted') {
      setTickets((prev: any) => prev.filter((t: any) => t.id !== ticketId));
      return;
    }
    if (type === 'support_tickets_read_all') {
      const stamp = new Date().toISOString();
      setTickets((prev: any) => prev.map((t: any) => (t.read_at ? t : { ...t, read_at: stamp })));
      return;
    }
    if (!ticket) return;
    setTickets((prev: any) => {
      const without = prev.filter((t: any) => t.id !== ticket.id);
      // A status/type/approval change can move a ticket out of the active filter.
      const statusOk = activeStatusFilter.statuses.includes(ticket.status);
      const typeOk = typeFilter === 'all' || ticket.type === typeFilter;
      const approvalOk =
        !votingEnabled ||
        ticket.type !== 'feature_request' ||
        (ticket.approval_status ?? 'pending') === approvalFilter;
      if (!statusOk || !typeOk || !approvalOk) return without;
      return sortTickets([...without, ticket]);
    });
  }, [
    lastSupportTicketEvent,
    projectId,
    activeStatusFilter,
    typeFilter,
    votingEnabled,
    approvalFilter,
  ]);
  const openReplay = useCallback((ref: any) => {
    const url = resolveReplayUrl(ref);
    if (url) Linking.openURL(url).catch(() => {});
  }, []);
  // Tapping a ticket marks it read: optimistic local flip + fire-and-forget
  // POST (the WebSocket echo refreshes the drawer badge).
  const markRead = useCallback(
    (ticket: any) => {
      if (!ticket || ticket.read_at) return;
      const stamp = new Date().toISOString();
      setTickets((prev: any) =>
        prev.map((t: any) => (t.id === ticket.id && !t.read_at ? { ...t, read_at: stamp } : t)),
      );
      api.markSupportTicketRead(projectId, ticket.id).catch(() => {});
    },
    [projectId],
  );
  const hasUnread = tickets.some((t: any) => !t.read_at);
  // Re-sort for display when the sort mode changes. The write paths keep
  // `tickets` in priority order; this memo applies the pure-date ordering on
  // top when selected, so toggling never needs a refetch.
  const sortedTickets = useMemo(() => sortTickets(tickets, sortMode), [tickets, sortMode]);
  const markAllRead = useCallback(() => {
    const stamp = new Date().toISOString();
    setTickets((prev: any) => prev.map((t: any) => (t.read_at ? t : { ...t, read_at: stamp })));
    setSupportUnreadCount(projectId, 0);
    api.markAllSupportTicketsRead(projectId).catch(() => {});
  }, [projectId, setSupportUnreadCount]);
  // Optimistically drop a row once its DELETE succeeds, independent of the
  // support_ticket_deleted WebSocket echo (which still arrives for other
  // clients).
  const removeTicket = useCallback((ticketId: any) => {
    setTickets((prev: any) => prev.filter((t: any) => t.id !== ticketId));
  }, []);
  // Insert/replace a ticket honouring the active filters — a status/type change
  // can move it out of the current view, so drop it then.
  const upsertOrDrop = (updated: any) => {
    setTickets((prev: any) => {
      const without = prev.filter((t: any) => t.id !== updated.id);
      const statusOk = activeStatusFilter.statuses.includes(updated.status);
      const typeOk = typeFilter === 'all' || updated.type === typeFilter;
      const approvalOk =
        !votingEnabled ||
        updated.type !== 'feature_request' ||
        (updated.approval_status ?? 'pending') === approvalFilter;
      if (!statusOk || !typeOk || !approvalOk) return without;
      return sortTickets([...without, updated]);
    });
    // Keep an open detail sheet in lock-step with the list. Every mutation
    // path (status, type, severity — optimistic write, server reconcile, and
    // rollback) funnels through here, so the sheet never shows a stale value.
    // Merge rather than replace: PATCH responses omit detail-only fields the
    // sheet loaded separately (release_notifications), which a bare
    // assignment would blank out.
    setSelectedTicket((cur: any) => mergeTicketDetail(cur, updated));
  };
  // Optimistically apply a status change, reconciling with the server's row.
  const setStatus = async (ticket: any, status: any, reason: any) => {
    upsertOrDrop({ ...ticket, status, wont_do_reason: status === 'wont_do' ? reason : null });
    try {
      const updated = await api.setSupportTicketStatus(projectId, ticket.id, status, reason);
      if (updated) upsertOrDrop(updated);
    } catch (err: any) {
      upsertOrDrop(ticket); // revert
      Alert.alert('Could not update status', err?.message || 'Failed to update status');
    }
  };
  const handleWontDo = (ticket: any) => {
    setWontDoTicket(ticket);
    setWontDoReason(ticket.wont_do_reason || '');
  };
  const submitWontDo = async () => {
    const reason = wontDoReason.trim();
    if (!reason || !wontDoTicket) return;
    const target = wontDoTicket;
    setWontDoTicket(null);
    await setStatus(target, 'wont_do', reason);
  };
  const setType = async (ticket: any, type: any) => {
    setReclassifyTicket(null);
    upsertOrDrop({ ...ticket, type });
    try {
      const updated = await api.setSupportTicketType(projectId, ticket.id, type);
      if (updated) upsertOrDrop(updated);
    } catch (err: any) {
      upsertOrDrop(ticket);
      Alert.alert('Could not reclassify ticket', err?.message || 'Failed to reclassify ticket');
    }
  };
  // Severity drives the queue order and the priority a converted card
  // inherits, so it stays editable after intake got it wrong.
  const setSeverity = async (ticket: any, severity: any) => {
    setSeverityTicket(null);
    upsertOrDrop({ ...ticket, severity });
    try {
      const updated = await api.setSupportTicketSeverity(projectId, ticket.id, severity);
      if (updated) upsertOrDrop(updated);
    } catch (err: any) {
      upsertOrDrop(ticket);
      Alert.alert('Could not change severity', err?.message || 'Failed to change severity');
    }
  };
  const handleTicketPress = useCallback(
    (ticket: any) => {
      markRead(ticket);
      setSelectedTicket(ticket);
      api
        .getSupportTicket(projectId, ticket.id)
        .then((detail: any) => {
          setSelectedTicket((cur: any) => mergeTicketDetail(cur, detail));
        })
        .catch(() => {});
    },
    [markRead, projectId],
  );
  const retryNotification = async (notification: any) => {
    if (!projectId || !selectedTicket || !notification?.id || !notification?.deployment_id) return;
    setRetryingNotificationId(notification.id);
    try {
      const res = await api.retryReleaseNotification(
        projectId,
        notification.deployment_id,
        notification.id,
      );
      const updatedNotification = res?.notification || {
        ...notification,
        status: 'pending',
        error_summary: null,
        can_retry: false,
      };
      const releaseNotifications = selectedTicket.release_notifications || [];
      const updatedTicket = {
        ...selectedTicket,
        release_notifications: releaseNotifications.map((item: any) =>
          item.id === notification.id ? updatedNotification : item,
        ),
      };
      setSelectedTicket(updatedTicket);
      upsertOrDrop(updatedTicket);
      Alert.alert('Customer Support', 'Release notification queued for retry');
    } catch (err: any) {
      Alert.alert('Retry failed', err?.message || 'Failed to retry release notification');
    } finally {
      setRetryingNotificationId(null);
    }
  };
  // Deep-link: a `support_ticket_created` notification tap routes here with the
  // triggering ticket id (see `notificationRouteToNavigation`). Open that
  // ticket once it's present in the loaded list instead of leaving the user on
  // the list. The ref guard makes it fire once per distinct target so backing
  // out (or a WebSocket list refresh) doesn't force the detail back open.
  const deepLinkedTicketId = route?.params?.ticketId;
  const deepLinkAppliedRef = useRef<any>(null);
  useEffect(() => {
    if (!deepLinkedTicketId) return;
    if (deepLinkAppliedRef.current === deepLinkedTicketId) return;
    const match = tickets.find((t: any) => t.id === deepLinkedTicketId);
    if (!match) return;
    deepLinkAppliedRef.current = deepLinkedTicketId;
    handleTicketPress(match);
  }, [deepLinkedTicketId, tickets, handleTicketPress]);
  const openCard = (cardId: string) => navigation?.navigate?.('Kanban', { projectId, cardId });
  const renderItem = ({ item }: any) => (
    <TicketCard
      item={item}
      projectId={projectId}
      onOpenReplay={openReplay}
      onDeleted={removeTicket}
      onPress={handleTicketPress}
      onSetStatus={setStatus}
      onWontDo={handleWontDo}
      onReclassify={setReclassifyTicket}
      onReRate={setSeverityTicket}
      onConverted={upsertOrDrop}
      onOpenCard={openCard}
      agents={projectAgents}
    />
  );
  if (selectedTicket) {
    const title = selectedTicket.subject?.trim() || selectedTicket.body?.trim() || '(no subject)';
    const screenshotUrl = resolveUploadUrl(selectedTicket.screenshot_ref);
    const releaseNotifications = selectedTicket.release_notifications || [];
    return (
      <SafeAreaView style={styles.container} edges={['top', 'bottom']}>
        <View style={styles.topBar}>
          <TouchableOpacity onPress={() => setSelectedTicket(null)} style={styles.menuButton}>
            <Text style={styles.backIcon}>{'\u2190'}</Text>
          </TouchableOpacity>
          <Text style={styles.title} numberOfLines={1}>
            Support ticket
          </Text>
        </View>
        <ScrollView contentContainerStyle={{ padding: 16 }}>
          <Text style={styles.detailTitle}>{title}</Text>
          <Text style={styles.detailMeta}>
            {TYPE_LABEL[selectedTicket.type] || 'Other'} · {selectedTicket.severity} ·{' '}
            {STATUS_LABEL[selectedTicket.status] || selectedTicket.status}
          </Text>
          <TouchableOpacity
            testID="detail-reclassify-ticket"
            onPress={() => setReclassifyTicket(selectedTicket)}
            style={styles.detailReclassifyButton}
          >
            <Text style={styles.statusActionText}>Reclassify</Text>
          </TouchableOpacity>
          <TouchableOpacity
            testID="detail-re-rate-ticket"
            onPress={() => setSeverityTicket(selectedTicket)}
            style={styles.detailReclassifyButton}
          >
            <Text style={styles.statusActionText}>Severity</Text>
          </TouchableOpacity>
          {selectedTicket.body ? (
            <Text style={styles.detailBody}>{selectedTicket.body}</Text>
          ) : null}
          {reporterText(selectedTicket) ? (
            <Text style={styles.reporter}>{reporterText(selectedTicket)}</Text>
          ) : null}
          {selectedTicket.status === 'wont_do' && selectedTicket.wont_do_reason ? (
            <View style={styles.wontDoBox} testID="detail-wont-do-reason">
              <Text style={styles.wontDoLabel}>Won&apos;t do</Text>
              <Text style={styles.wontDoText}>{selectedTicket.wont_do_reason}</Text>
            </View>
          ) : null}
          {selectedTicket.ai_summary ? (
            <View style={styles.aiBox}>
              <Text style={styles.aiLabel}>AI investigation</Text>
              <Text style={styles.aiText}>{selectedTicket.ai_summary}</Text>
            </View>
          ) : null}
          <TicketInvestigationControl
            projectId={projectId}
            ticket={selectedTicket}
            agents={projectAgents}
            onUpdated={upsertOrDrop}
          />
          <View style={styles.notificationSection}>
            <Text style={styles.notificationTitle}>Notifications</Text>
            {releaseNotifications.length === 0 ? (
              <Text style={styles.notificationEmpty}>No release notifications recorded.</Text>
            ) : (
              releaseNotifications.map((notification: any) => {
                const retrying = retryingNotificationId === notification.id;
                return (
                  <View key={notification.id} style={styles.notificationCard}>
                    <View style={styles.notificationHeader}>
                      <Text style={styles.notificationRecipient}>
                        {notificationRecipientLabel(notification)}
                      </Text>
                      <Text style={styles.notificationStatus}>
                        {notificationStatusLabel(notification)}
                      </Text>
                    </View>
                    <Text style={styles.notificationSubject} numberOfLines={2}>
                      {notification.subject || 'Release notification'}
                    </Text>
                    <Text style={styles.notificationMeta}>
                      {notification.attempts || 0} attempts
                      {notification.sent_at ? ` · sent ${relativeTime(notification.sent_at)}` : ''}
                    </Text>
                    {notification.error_summary ? (
                      <Text style={styles.notificationError}>{notification.error_summary}</Text>
                    ) : null}
                    {notification.can_retry ? (
                      <TouchableOpacity
                        onPress={() => retryNotification(notification)}
                        disabled={retrying}
                        style={[
                          styles.notificationRetryButton,
                          retrying && styles.convertButtonDisabled,
                        ]}
                      >
                        <Text style={styles.notificationRetryText}>
                          {retrying ? 'Retrying…' : 'Retry'}
                        </Text>
                      </TouchableOpacity>
                    ) : null}
                  </View>
                );
              })
            )}
          </View>
          {screenshotUrl ? (
            <Image
              source={serverAssetSource(screenshotUrl)}
              style={styles.detailScreenshot}
              resizeMode="contain"
            />
          ) : null}
          <SupportTicketAttachments
            projectId={projectId}
            ticket={selectedTicket}
            onUpdated={upsertOrDrop}
          />
          <CommentThread projectId={projectId} ticketId={selectedTicket.id} />
        </ScrollView>
        <Modal
          visible={!!reclassifyTicket}
          transparent
          animationType="fade"
          onRequestClose={() => setReclassifyTicket(null)}
        >
          <View style={styles.modalBackdrop}>
            <View style={styles.modalCard} testID="reclassify-modal">
              <Text style={styles.modalTitle}>Reclassify ticket</Text>
              {TYPE_OPTIONS.map((t: any) => {
                const active = reclassifyTicket?.type === t.key;
                return (
                  <TouchableOpacity
                    key={t.key}
                    testID={`reclassify-option-${t.key}`}
                    onPress={() =>
                      reclassifyTicket ? setType(reclassifyTicket, t.key) : undefined
                    }
                    style={[styles.reclassifyOption, active && styles.statusActionButtonActive]}
                  >
                    <Text
                      style={[styles.statusActionText, active && styles.statusActionTextActive]}
                    >
                      {t.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
              <View style={styles.modalActions}>
                <TouchableOpacity
                  onPress={() => setReclassifyTicket(null)}
                  style={styles.modalCancel}
                >
                  <Text style={styles.modalCancelText}>Cancel</Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </Modal>
        <Modal
          visible={!!severityTicket}
          transparent
          animationType="fade"
          onRequestClose={() => setSeverityTicket(null)}
        >
          <View style={styles.modalBackdrop}>
            <View style={styles.modalCard} testID="severity-modal">
              <Text style={styles.modalTitle}>Change severity</Text>
              {SEVERITY_OPTIONS.map((s: any) => {
                const active = severityTicket?.severity === s.key;
                return (
                  <TouchableOpacity
                    key={s.key}
                    testID={`severity-option-${s.key}`}
                    onPress={() =>
                      severityTicket ? setSeverity(severityTicket, s.key) : undefined
                    }
                    style={[styles.reclassifyOption, active && styles.statusActionButtonActive]}
                  >
                    <Text
                      style={[styles.statusActionText, active && styles.statusActionTextActive]}
                    >
                      {s.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
              <View style={styles.modalActions}>
                <TouchableOpacity
                  onPress={() => setSeverityTicket(null)}
                  style={styles.modalCancel}
                >
                  <Text style={styles.modalCancelText}>Cancel</Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </Modal>
      </SafeAreaView>
    );
  }
  return (
    <SafeAreaView style={styles.container} edges={['top', 'bottom']}>
      <View style={styles.topBar}>
        <TouchableOpacity onPress={openSidebar} style={styles.menuButton}>
          <Text style={styles.menuIcon}>{'☰'}</Text>
        </TouchableOpacity>
        <Text style={styles.title}>Customer Support</Text>
        {hasUnread ? (
          <TouchableOpacity
            onPress={markAllRead}
            testID="mark-all-read"
            style={styles.markAllButton}
          >
            <Text style={styles.markAllText}>Mark all read</Text>
          </TouchableOpacity>
        ) : null}
        {project && (
          <Text style={styles.projectLabel} numberOfLines={1}>
            {project.name}
          </Text>
        )}
      </View>

      <View style={styles.tabRow}>
        {[
          { key: 'issues', label: 'Issues' },
          // The Voting tab only exists while the project's voting system is on;
          // off (default) means no voting page at all.
          ...(votingEnabled ? [{ key: 'voting', label: 'Voting' }] : []),
        ].map((t: any) => (
          <TouchableOpacity
            key={t.key}
            testID={`support-tab-${t.key}`}
            accessibilityState={{ selected: activeTab === t.key }}
            onPress={() => setActiveTab(t.key)}
            style={[styles.tabButton, activeTab === t.key && styles.tabButtonActive]}
          >
            <Text style={[styles.tabText, activeTab === t.key && styles.tabTextActive]}>
              {t.label}
            </Text>
          </TouchableOpacity>
        ))}
        {/* Admin-only voting on/off toggle. Enabling reveals the Voting tab and
            gates feature requests through approval; disabling hides the tab
            without destroying any existing votes/comments. */}
        {isAdmin ? (
          <TouchableOpacity
            testID="support-voting-toggle"
            accessibilityState={{ selected: votingEnabled }}
            disabled={votingSaving}
            onPress={toggleVoting}
            style={[styles.votingToggle, votingEnabled && styles.votingToggleActive]}
          >
            <Text style={[styles.votingToggleText, votingEnabled && styles.votingToggleTextActive]}>
              Voting {votingEnabled ? 'on' : 'off'}
            </Text>
          </TouchableOpacity>
        ) : null}
        {activeTab === 'voting' ? (
          <TouchableOpacity
            testID="voting-setup-launcher"
            onPress={() => setLauncherOpen(true)}
            style={styles.votingSetupLauncher}
          >
            <Text style={styles.votingSetupLauncherText}>Set up voting in an app</Text>
          </TouchableOpacity>
        ) : null}
      </View>

      {activeTab === 'voting' ? (
        <VotingTab
          projectId={projectId}
          onOpen={handleTicketPress}
          onOpenReplay={openReplay}
          ticketHandlers={{
            onOpenCard: openCard,
            onSetStatus: setStatus,
            onWontDo: handleWontDo,
            onReclassify: setReclassifyTicket,
            onReRate: setSeverityTicket,
            agents: projectAgents,
          }}
        />
      ) : (
        <>
          <View style={styles.filterRow}>
            {STATUS_FILTERS.map((f: any) => (
              <TouchableOpacity
                key={f.key}
                testID={`status-filter-${f.key}`}
                onPress={() => setStatusFilter(f.key)}
                style={[styles.filterButton, statusFilter === f.key && styles.filterButtonActive]}
              >
                <Text
                  style={[styles.filterText, statusFilter === f.key && styles.filterTextActive]}
                >
                  {f.label}
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          <View style={styles.typeFilterRow}>
            {TYPE_FILTERS.map((f: any) => (
              <TouchableOpacity
                key={f.key}
                testID={`type-filter-${f.key}`}
                onPress={() => setTypeFilter(f.key)}
                style={[styles.typeFilterButton, typeFilter === f.key && styles.filterButtonActive]}
              >
                <Text style={[styles.filterText, typeFilter === f.key && styles.filterTextActive]}>
                  {f.label}
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          {/* Approval bucket — only relevant while the voting/approval system
              is on. Defaults to Approved (the classic gated queue). */}
          {votingEnabled ? (
            <View style={styles.typeFilterRow} testID="approval-filter-group">
              <Text style={styles.sortLabel}>Approval</Text>
              {APPROVAL_FILTERS.map((f: any) => (
                <TouchableOpacity
                  key={f.key}
                  testID={`approval-filter-${f.key}`}
                  onPress={() => setApprovalFilter(f.key)}
                  style={[
                    styles.typeFilterButton,
                    approvalFilter === f.key && styles.filterButtonActive,
                  ]}
                >
                  <Text
                    style={[styles.filterText, approvalFilter === f.key && styles.filterTextActive]}
                  >
                    {f.label}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
          ) : null}

          <View style={styles.sortRow}>
            <Text style={styles.sortLabel}>Sort</Text>
            {SORT_MODES.map((s: any) => (
              <TouchableOpacity
                key={s.key}
                testID={`sort-mode-${s.key}`}
                onPress={() => setSortMode(s.key)}
                style={[styles.typeFilterButton, sortMode === s.key && styles.filterButtonActive]}
              >
                <Text style={[styles.filterText, sortMode === s.key && styles.filterTextActive]}>
                  {s.label}
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          {loading ? (
            <View style={styles.centerState}>
              <ActivityIndicator size="small" color={colors.gray400} />
            </View>
          ) : error ? (
            <View style={styles.centerState}>
              <Text style={styles.errorText}>{error}</Text>
            </View>
          ) : tickets.length === 0 ? (
            <View style={styles.centerState}>
              <Text style={styles.emptyTitle}>No support requests</Text>
              <Text style={styles.emptyDesc}>
                Incoming requests appear here, most urgent first.
              </Text>
            </View>
          ) : (
            <FlatList
              data={sortedTickets}
              keyExtractor={(item: any) => item.id}
              contentContainerStyle={{ padding: 12 }}
              renderItem={renderItem}
            />
          )}
        </>
      )}

      <Modal
        visible={!!wontDoTicket}
        transparent
        animationType="fade"
        onRequestClose={() => setWontDoTicket(null)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard} testID="wont-do-modal">
            <Text style={styles.modalTitle}>Won&apos;t do — why?</Text>
            <TextInput
              testID="wont-do-input"
              value={wontDoReason}
              onChangeText={setWontDoReason}
              placeholder="Reason this won't be done"
              placeholderTextColor={colors.gray600}
              style={styles.modalInput}
              multiline
              autoFocus
            />
            <View style={styles.modalActions}>
              <TouchableOpacity onPress={() => setWontDoTicket(null)} style={styles.modalCancel}>
                <Text style={styles.modalCancelText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                testID="wont-do-save"
                onPress={submitWontDo}
                disabled={!wontDoReason.trim()}
                style={[styles.modalSave, !wontDoReason.trim() && styles.convertButtonDisabled]}
              >
                <Text style={styles.modalSaveText}>Save</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
      <Modal
        visible={!!reclassifyTicket}
        transparent
        animationType="fade"
        onRequestClose={() => setReclassifyTicket(null)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard} testID="reclassify-modal">
            <Text style={styles.modalTitle}>Reclassify ticket</Text>
            {TYPE_OPTIONS.map((t: any) => {
              const active = reclassifyTicket?.type === t.key;
              return (
                <TouchableOpacity
                  key={t.key}
                  testID={`reclassify-option-${t.key}`}
                  onPress={() => (reclassifyTicket ? setType(reclassifyTicket, t.key) : undefined)}
                  style={[styles.reclassifyOption, active && styles.statusActionButtonActive]}
                >
                  <Text style={[styles.statusActionText, active && styles.statusActionTextActive]}>
                    {t.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
            <View style={styles.modalActions}>
              <TouchableOpacity
                onPress={() => setReclassifyTicket(null)}
                style={styles.modalCancel}
              >
                <Text style={styles.modalCancelText}>Cancel</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
      <Modal
        visible={!!severityTicket}
        transparent
        animationType="fade"
        onRequestClose={() => setSeverityTicket(null)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard} testID="severity-modal">
            <Text style={styles.modalTitle}>Change severity</Text>
            {SEVERITY_OPTIONS.map((s: any) => {
              const active = severityTicket?.severity === s.key;
              return (
                <TouchableOpacity
                  key={s.key}
                  testID={`severity-option-${s.key}`}
                  onPress={() => (severityTicket ? setSeverity(severityTicket, s.key) : undefined)}
                  style={[styles.reclassifyOption, active && styles.statusActionButtonActive]}
                >
                  <Text style={[styles.statusActionText, active && styles.statusActionTextActive]}>
                    {s.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
            <View style={styles.modalActions}>
              <TouchableOpacity onPress={() => setSeverityTicket(null)} style={styles.modalCancel}>
                <Text style={styles.modalCancelText}>Cancel</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
      {launcherOpen ? (
        <VotingScaffolderModal
          currentProjectId={projectId}
          onClose={() => setLauncherOpen(false)}
          onOpened={(target) => {
            setLauncherOpen(false);
            if (target.agentId) setActiveAgentId(target.agentId);
            setActiveSessionId(target.sessionId);
            if (navigation && typeof navigation.navigate === 'function') {
              navigation.navigate('Chat');
            }
          }}
        />
      ) : null}
    </SafeAreaView>
  );
}
const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.gray950 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
    gap: 8,
  },
  menuButton: { padding: 4 },
  menuIcon: { fontSize: 22, color: colors.gray400 },
  title: { fontSize: 17, fontWeight: '600', color: colors.white, flexShrink: 1 },
  markAllButton: {
    marginLeft: 'auto',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
  },
  markAllText: { fontSize: 11, color: colors.gray300, fontWeight: '600' },
  projectLabel: { marginLeft: 'auto', fontSize: 12, color: colors.gray500, maxWidth: 120 },
  filterRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 6,
  },
  filterButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
    backgroundColor: colors.gray800,
  },
  filterButtonActive: { backgroundColor: colors.gray700 },
  filterText: { fontSize: 12, color: colors.gray500 },
  filterTextActive: { color: colors.gray200, fontWeight: '600' },
  centerState: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32 },
  emptyTitle: { fontSize: 16, fontWeight: '600', color: colors.gray400, marginBottom: 6 },
  emptyDesc: { fontSize: 13, color: colors.gray600, textAlign: 'center', lineHeight: 18 },
  errorText: { fontSize: 13, color: colors.red400, textAlign: 'center' },
  card: {
    backgroundColor: colors.gray900,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.gray800,
    paddingHorizontal: 12,
    paddingVertical: 12,
    marginBottom: 8,
  },
  cardUnread: { borderLeftWidth: 3, borderLeftColor: colors.blue400 },
  unreadDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: colors.blue400 },
  badgeRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  severityBadge: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, borderWidth: 1 },
  severityText: { fontSize: 10, fontWeight: '700', textTransform: 'uppercase' },
  typeBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    backgroundColor: colors.gray800,
  },
  typeText: { fontSize: 10, fontWeight: '600', color: colors.gray300 },
  statusBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    backgroundColor: colors.gray700_40,
  },
  statusText: { fontSize: 10, color: colors.gray500 },
  releaseBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: colors.emerald500,
    backgroundColor: colors.gray900,
  },
  releaseText: { fontSize: 10, color: colors.emerald300, fontWeight: '600' },
  time: { fontSize: 11, color: colors.gray600, marginLeft: 'auto' },
  cardTitle: { fontSize: 14, color: colors.gray200, fontWeight: '600', marginTop: 6 },
  cardTitleUnread: { color: colors.white, fontWeight: '700' },
  cardBody: { fontSize: 12, color: colors.gray500, marginTop: 4 },
  reporter: { fontSize: 11, color: colors.gray600, marginTop: 6 },
  aiBox: {
    marginTop: 8,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.purple900_40,
    backgroundColor: colors.purple900_40,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  aiLabel: {
    fontSize: 10,
    fontWeight: '700',
    color: colors.purple400,
    textTransform: 'uppercase',
    marginBottom: 2,
  },
  aiText: { fontSize: 12, color: colors.gray300 },
  investigationBox: {
    marginTop: 12,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
    backgroundColor: colors.gray950,
    padding: 10,
  },
  investigationLabel: {
    fontSize: 10,
    fontWeight: '700',
    color: colors.gray500,
    textTransform: 'uppercase',
    marginBottom: 8,
  },
  investigationRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  investigationPicker: {
    flex: 1,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 7,
  },
  investigationPickerText: { color: colors.gray300, fontSize: 11 },
  investigateButton: {
    borderWidth: 1,
    borderColor: colors.purple400,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  investigateButtonText: { color: colors.purple400, fontSize: 11, fontWeight: '700' },
  replayLink: { fontSize: 12, color: colors.blue400, marginTop: 8 },
  screenshot: {
    marginTop: 8,
    width: '100%',
    height: 160,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray900,
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 10,
  },
  convertOptions: { marginTop: 10, gap: 8 },
  linkOptions: { marginTop: 10, gap: 8 },
  linkLabel: { fontSize: 13, color: colors.gray300, fontWeight: '600' },
  linkHint: { fontSize: 12, color: colors.gray500, paddingVertical: 6 },
  linkCardList: {
    maxHeight: 160,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
    backgroundColor: colors.gray800,
  },
  linkCardOption: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray700,
  },
  linkCardOptionActive: { backgroundColor: colors.gray700 },
  linkCardOptionText: { fontSize: 12, color: colors.gray300 },
  linkCardOptionTextActive: { color: colors.white, fontWeight: '600' },
  autoMergeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  autoMergeLabel: { fontSize: 13, color: colors.gray300 },
  assignAgentRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  assignAgentChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    marginRight: 6,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.gray700,
  },
  assignAgentChipActive: { backgroundColor: colors.gray700, borderColor: colors.gray500 },
  assignAgentChipText: { fontSize: 12, color: colors.gray300 },
  assignAgentChipTextActive: { color: colors.white, fontWeight: '600' },
  convertComment: {
    backgroundColor: colors.gray800,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    paddingHorizontal: 10,
    paddingVertical: 8,
    color: colors.white,
    fontSize: 13,
    minHeight: 56,
    textAlignVertical: 'top',
  },
  convertButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray800,
  },
  convertButtonDisabled: { opacity: 0.5 },
  convertButtonText: { fontSize: 12, color: colors.gray300, fontWeight: '600' },
  convertedText: { fontSize: 12, color: colors.emerald400 },
  convertErrorText: { fontSize: 11, color: colors.red400 },
  deleteButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
  },
  deleteButtonText: { fontSize: 12, color: colors.red400, fontWeight: '600' },
  backIcon: { fontSize: 22, color: colors.gray400 },
  detailTitle: { fontSize: 18, fontWeight: '700', color: colors.white, marginBottom: 8 },
  detailMeta: { fontSize: 12, color: colors.gray500, marginBottom: 12 },
  detailReclassifyButton: {
    alignSelf: 'flex-start',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    marginBottom: 12,
  },
  detailBody: { fontSize: 14, color: colors.gray300, lineHeight: 20 },
  detailScreenshot: {
    marginTop: 12,
    width: '100%',
    height: 220,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray900,
  },
  notificationSection: { marginTop: 12, gap: 8 },
  notificationTitle: {
    fontSize: 11,
    fontWeight: '700',
    color: colors.gray500,
    textTransform: 'uppercase',
  },
  notificationEmpty: { color: colors.gray500, fontSize: 12 },
  notificationCard: {
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
    backgroundColor: colors.gray900,
    padding: 10,
    gap: 5,
  },
  notificationHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  notificationRecipient: { flex: 1, color: colors.gray200, fontSize: 13, fontWeight: '700' },
  notificationStatus: { color: colors.gray400, fontSize: 11 },
  notificationSubject: { color: colors.gray400, fontSize: 12 },
  notificationMeta: { color: colors.gray500, fontSize: 11 },
  notificationError: { color: colors.red400, fontSize: 12 },
  notificationRetryButton: {
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    marginTop: 2,
  },
  notificationRetryText: { color: colors.gray300, fontSize: 12, fontWeight: '700' },
  typeFilterRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    paddingHorizontal: 12,
    paddingBottom: 8,
    gap: 6,
  },
  typeFilterButton: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 6,
    backgroundColor: colors.gray800,
  },
  sortRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    paddingHorizontal: 12,
    paddingBottom: 8,
    gap: 6,
  },
  sortLabel: { color: colors.gray600, fontSize: 11, marginRight: 2 },
  statusActionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 8,
  },
  statusActionButton: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
  },
  statusActionButtonActive: { backgroundColor: colors.gray700 },
  statusActionText: { fontSize: 11, color: colors.gray400, fontWeight: '600' },
  statusActionTextActive: { color: colors.gray200 },
  wontDoBox: {
    marginTop: 8,
    borderLeftWidth: 2,
    borderLeftColor: colors.gray700,
    paddingLeft: 8,
  },
  wontDoLabel: {
    fontSize: 10,
    fontWeight: '700',
    color: colors.gray500,
    textTransform: 'uppercase',
    marginBottom: 2,
  },
  wontDoText: { fontSize: 12, color: colors.gray300 },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  modalCard: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: colors.gray900,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.gray800,
    padding: 16,
  },
  modalTitle: { fontSize: 15, fontWeight: '700', color: colors.white, marginBottom: 10 },
  modalInput: {
    minHeight: 64,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    backgroundColor: colors.gray950,
    color: colors.gray100,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
    textAlignVertical: 'top',
  },
  modalActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10, marginTop: 12 },
  modalCancel: { paddingHorizontal: 12, paddingVertical: 8 },
  modalCancelText: { fontSize: 13, color: colors.gray400, fontWeight: '600' },
  modalSave: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray800,
  },
  modalSaveText: { fontSize: 13, color: colors.gray200, fontWeight: '700' },
  reclassifyOption: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    marginBottom: 8,
  },
  tabRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 4,
  },
  tabButton: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 6,
    backgroundColor: colors.gray800,
  },
  tabButtonActive: { backgroundColor: colors.gray700 },
  tabText: { fontSize: 12, color: colors.gray500 },
  tabTextActive: { color: colors.gray100, fontWeight: '700' },
  votingSetupLauncher: {
    marginLeft: 'auto',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
  },
  votingSetupLauncherText: { fontSize: 11, color: colors.gray300, fontWeight: '600' },
  votingToggle: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
  },
  votingToggleActive: { borderColor: colors.emerald600, backgroundColor: colors.emerald900_40 },
  votingToggleText: { fontSize: 11, color: colors.gray400, fontWeight: '600' },
  votingToggleTextActive: { color: colors.emerald300 },
  votingItem: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 8,
  },
  voteColumn: {
    alignItems: 'center',
    justifyContent: 'flex-start',
    paddingTop: 4,
    width: 36,
    gap: 2,
  },
  voteButton: {
    width: 30,
    height: 30,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    alignItems: 'center',
    justifyContent: 'center',
  },
  voteButtonUpActive: { borderColor: colors.emerald500, backgroundColor: colors.gray900 },
  voteButtonDownActive: { borderColor: colors.rose400, backgroundColor: colors.gray900 },
  voteButtonDisabled: { opacity: 0.4 },
  voteArrow: { fontSize: 12, color: colors.gray500 },
  voteArrowUpActive: { color: colors.emerald300 },
  voteArrowDownActive: { color: colors.rose400 },
  voteScore: { fontSize: 13, fontWeight: '700', color: colors.gray200, paddingVertical: 2 },
  votingItemBody: { flex: 1 },
  approvalBadge: {
    alignSelf: 'flex-start',
    fontSize: 10,
    fontWeight: '700',
    color: colors.amber400,
    marginBottom: 4,
  },
  approvalRow: { flexDirection: 'row', gap: 8, marginTop: 8 },
  approvalButton: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
    paddingVertical: 6,
    paddingHorizontal: 12,
  },
  approvalButtonDisabled: { opacity: 0.4 },
  approveText: { fontSize: 12, fontWeight: '600', color: colors.emerald300 },
  denyText: { fontSize: 12, fontWeight: '600', color: colors.rose400 },
  pauseText: { fontSize: 12, fontWeight: '600', color: colors.gray200 },
  pausedBadge: {
    alignSelf: 'flex-start',
    fontSize: 10,
    fontWeight: '700',
    color: colors.gray300,
    marginBottom: 4,
  },
  commentSection: { marginTop: 16, gap: 8 },
  commentSectionTitle: {
    fontSize: 11,
    fontWeight: '700',
    color: colors.gray500,
    textTransform: 'uppercase',
  },
  commentEmpty: { fontSize: 12, color: colors.gray500 },
  commentList: { gap: 8 },
  commentRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
    backgroundColor: colors.gray900,
    padding: 10,
  },
  commentRowMain: { flex: 1 },
  commentMeta: { fontSize: 11, color: colors.gray500, marginBottom: 2 },
  commentBody: { fontSize: 13, color: colors.gray300 },
  commentHideButton: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
  },
  commentHideText: { fontSize: 11, color: colors.red400, fontWeight: '600' },
  commentNameInput: {
    backgroundColor: colors.gray950,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    paddingHorizontal: 10,
    paddingVertical: 8,
    color: colors.gray100,
    fontSize: 12,
  },
  commentBodyInput: {
    backgroundColor: colors.gray950,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    paddingHorizontal: 10,
    paddingVertical: 8,
    color: colors.gray100,
    fontSize: 13,
    minHeight: 56,
    textAlignVertical: 'top',
  },
  commentSubmitButton: {
    alignSelf: 'flex-end',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray800,
  },
  commentSubmitText: { fontSize: 12, color: colors.gray200, fontWeight: '700' },
});

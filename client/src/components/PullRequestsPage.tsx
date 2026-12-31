import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import HubChatBacklinks from './HubChatBacklinks';
import {
  GitPullRequest,
  GitMerge,
  GitCommit,
  CheckCircle2,
  XCircle,
  Clock,
  AlertCircle,
  ExternalLink,
  ArrowLeft,
  RefreshCw,
  Loader2,
  MessageSquare,
  Wrench,
  Eye,
  Bot,
  Search,
  Zap,
  ZapOff,
  Undo2,
  GitBranch,
} from 'lucide-react';
import { Pencil, Check, X, Sparkles, SquareKanban, Layers } from 'lucide-react';
import { api } from '../utils/api';
import FileDiffView from './FileDiffView';
import { PullVerificationEvidence } from './finalize/VerificationEvidencePanel';
import { PullIntentPanel } from './PullIntentPanel';
import ScheduleAutoMergeButton from './ScheduleAutoMergeButton';
import PrEnvironmentShareLinks from './PrEnvironmentShareLinks';
import CopyBranchButton from './CopyBranchButton';
import { resolvePrEnvironmentOpenUrl } from '@shared/utils/prEnvironmentShare';
import { MarkdownContent } from './MarkdownRenderer';
import { RunRow } from './CiRunsSection';
import {
  relativePrTime,
  diffSummary,
  summarizeChecks,
  checksBadge,
  summarizeReviews,
  reviewsBadge,
  mergeableBadge,
  reviewDecisionListBadge,
  mergePipelineListBadge,
  checkRowStyle,
  reviewStateColor,
  mergeButtonState,
  autoMergeToggleState,
  buildPrActivityTimeline,
} from '../utils/prFormatting';
import {
  prPreviewViewState,
  prPreviewAvailable,
  prPreviewCanStart,
  prEnvironmentPollMs,
  startPrEnvironmentPoller,
} from '@shared/utils/prPreview';
import { prAgentReviewProgress } from '@shared/utils/prAgentReview';
import { updateBranchButtonState } from '@shared/utils/prUpdateBranch';
import { repositoryTabs } from '@shared/utils/projectDestinations';
import GitHubRepoChrome from './github/GitHubRepoChrome';
import { parsePrSearchQuery, prMatchesMerged, prMatchesTerms } from './github/prSearchQuery';

// Shared atoms

function Badge({ label, color, bg, title }: any) {
  return (
    <span
      title={title || undefined}
      className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold ${bg} ${color}`}
    >
      {label}
    </span>
  );
}

/** Pulsing chip shown while the Reviewer agent is working on a PR. */
function AgentReviewInProgressBadge({ progress, testId }: any) {
  return (
    <span
      role="status"
      title={progress.detail}
      aria-label={progress.detail}
      data-testid={testId}
      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-sky-500/10 text-sky-300"
    >
      <span className="relative flex h-2 w-2" aria-hidden>
        <span className="absolute inline-flex h-full w-full rounded-full bg-sky-400 opacity-75 animate-ping" />
        <span className="relative inline-flex h-2 w-2 rounded-full bg-sky-400" />
      </span>
      {progress.label}
    </span>
  );
}

/** Label for a PR's epic association (relation is from the PR's point of view). */
function epicRelationLabel(epic: any): string {
  const name = epic?.name || 'epic';
  return epic?.relation === 'integration' ? `Ships ${name}` : `Part of ${name}`;
}

/**
 * Chip surfacing the epic whose feature branch this PR merges into (`targets`)
 * or ships onward (`integration`). Navigates to the epic when `onOpenEpic` is
 * wired, otherwise renders as a static, titled label.
 */
function LinkedEpicChip({ epic, onOpenEpic, prNumber }: any) {
  if (!epic) return null;
  const label = epicRelationLabel(epic);
  const title = epic.feature_branch ? `Epic feature branch: ${epic.feature_branch}` : 'Linked epic';
  const cls =
    'mt-1 inline-flex items-center gap-1.5 text-xs text-indigo-300 bg-indigo-500/10 px-2 py-1 rounded-lg transition-colors';
  if (typeof onOpenEpic === 'function') {
    return (
      <button
        type="button"
        onClick={(e: any) => {
          e.preventDefault();
          e.stopPropagation();
          onOpenEpic(epic.id);
        }}
        title={title}
        data-testid={`pr-linked-epic-${prNumber}`}
        className={`${cls} hover:bg-indigo-500/20 hover:text-indigo-100`}
      >
        <Layers size={12} className="flex-shrink-0" />
        <span className="truncate max-w-[20rem]">{label}</span>
      </button>
    );
  }
  return (
    <div className={cls} title={title} data-testid={`pr-linked-epic-${prNumber}`}>
      <Layers size={12} className="flex-shrink-0" />
      <span className="truncate max-w-[20rem]">{label}</span>
    </div>
  );
}

const CHECK_ICONS = {
  success: CheckCircle2,
  failure: XCircle,
  pending: Clock,
  unknown: AlertCircle,
} as Record<string, any>;

// List view

const STATE_TABS = [
  { key: 'open', label: 'Open' },
  { key: 'closed', label: 'Closed' },
  { key: 'all', label: 'All' },
];

/** Rows per page. The server clamps `limit` to 100. */
const PAGE_SIZE = 25;
/**
 * Text search filters client-side, so it must run over the whole result set —
 * filtering one 25-row page hides matches that live on page 2. In search mode
 * the list is fetched at the server's max page size until exhausted or this
 * many pages, and the pager is replaced by a result count.
 */
const SEARCH_PAGE_SIZE = 100;
const SEARCH_MAX_PAGES = 5;

function prListIconClass(pr: any) {
  if (pr.merged || pr.merged_at) return 'text-gh-done';
  if ((pr.state || '').toLowerCase() === 'closed') return 'text-gh-danger';
  if (pr.draft) return 'text-gh-muted';
  return 'text-gh-success';
}

function PrListItem({
  pr,
  onOpen,
  onResolveRow,
  onMergeRow,
  resolveAgentId,
  resolvingThisRow,
  mergingThisRow,
  bulkResolving,
  spawnedSessionId,
  onOpenSession,
  onOpenEpic,
}: any) {
  const diff = diffSummary(pr);
  const showCi = Array.isArray(pr.check_rollup) && pr.check_rollup.length > 0;
  const ciBadge = showCi ? checksBadge(summarizeChecks(pr.check_rollup)) : null;
  const reviewB = reviewDecisionListBadge(pr.review_decision);
  const mBadge = mergeableBadge(pr.mergeable);
  const pipeB = mergePipelineListBadge(pr);
  const agentReview = prAgentReviewProgress(pr);
  const resolveBusy = bulkResolving || resolvingThisRow;
  const resolveDisabled = !resolveAgentId || resolveBusy;
  const mergeState = mergeButtonState(pr);
  const mergeBusy = bulkResolving || mergingThisRow;
  const mergeDisabled = !mergeState.enabled || mergeBusy;
  const mergeTitle = mergeBusy
    ? 'Merging…'
    : !pr.html_url
      ? 'No PR URL available'
      : mergeState.reason;
  const resolveTitle = !resolveAgentId
    ? 'No agents configured'
    : bulkResolving
      ? 'Resolve all in progress…'
      : resolvingThisRow
        ? 'Resolving…'
        : 'Bring this PR into a session — resolve conflicts, tests, and review feedback, then auto-push';
  const commentCount = Number(pr.comments || 0) + Number(pr.review_comments || 0);
  const Icon = pr.merged || pr.merged_at ? GitMerge : GitPullRequest;

  return (
    <div className="flex gap-2 w-full px-4 py-3 hover:bg-gh-subtle items-start border-b border-gh-borderMuted last:border-b-0">
      <Icon size={16} className={`mt-1 flex-shrink-0 ${prListIconClass(pr)}`} aria-hidden />
      <button
        type="button"
        onClick={onOpen}
        className="flex-1 min-w-0 text-left rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-gh-accent/60"
      >
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-[16px] font-semibold text-gh-fg hover:text-gh-accent leading-snug">
            {pr.title}
          </span>
          {pr.draft && (
            <span className="text-[12px] px-1.5 rounded-full border border-gh-border text-gh-muted">
              Draft
            </span>
          )}
        </div>
        <div className="mt-1 text-[12px] text-gh-muted">
          #{pr.number} opened {relativePrTime(pr.created_at || pr.updated_at)}
          {pr.user ? ` by ${pr.user}` : ''}
          {pr.head ? (
            <>
              {' '}
              ·{' '}
              <code className="text-[11px] bg-gh-subtle border border-gh-borderMuted rounded px-1">
                {pr.head}
              </code>
              {' into '}
              <code className="text-[11px] bg-gh-subtle border border-gh-borderMuted rounded px-1">
                {pr.base || 'main'}
              </code>
            </>
          ) : null}
        </div>
        {pr.linked_card && (
          <div
            className="mt-1 flex items-center gap-1.5 text-xs text-sky-300/90"
            data-testid={`pr-linked-card-${pr.number}`}
          >
            <SquareKanban size={12} className="flex-shrink-0" />
            <span className="truncate">{pr.linked_card.title}</span>
          </div>
        )}
        {pr.linked_epic && (
          <LinkedEpicChip epic={pr.linked_epic} onOpenEpic={onOpenEpic} prNumber={pr.number} />
        )}
        {diff && <div className="mt-1 text-xs text-gray-400 tabular-nums">{diff}</div>}
        {(ciBadge || reviewB || mBadge.show || pipeB || agentReview) && (
          <div className="mt-2 flex flex-wrap gap-1.5 items-center">
            {agentReview && (
              <AgentReviewInProgressBadge
                progress={agentReview}
                testId={`pr-agent-review-in-progress-${pr.number}`}
              />
            )}
            {ciBadge && <Badge label={ciBadge.label} color={ciBadge.color} bg={ciBadge.bg} />}
            {reviewB && <Badge label={reviewB.label} color={reviewB.color} bg={reviewB.bg} />}
            {mBadge.show && (
              <Badge
                label={mBadge.label}
                color={mBadge.good ? 'text-emerald-400' : 'text-red-400'}
                bg={mBadge.good ? 'bg-emerald-500/10' : 'bg-red-500/10'}
              />
            )}
            {pipeB && (
              <Badge label={pipeB.label} color={pipeB.color} bg={pipeB.bg} title={pipeB.title} />
            )}
          </div>
        )}
        {Array.isArray(pr.labels) && pr.labels.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {pr.labels.slice(0, 4).map((l: any) => (
              <span
                key={l.name}
                className="px-1.5 py-0 text-[11px] leading-[18px] font-medium text-sky-300 bg-sky-500/10 border border-sky-500/20 rounded-md"
              >
                {l.name}
              </span>
            ))}
          </div>
        )}
      </button>
      <div className="flex-shrink-0 self-center flex flex-row gap-1.5 items-center">
        {commentCount > 0 && (
          <span
            className="flex items-center gap-1 text-xs text-gh-muted tabular-nums"
            title="Comments"
          >
            <MessageSquare size={14} />
            {commentCount}
          </span>
        )}
        <button
          type="button"
          onClick={(e: any) => {
            e.preventDefault();
            e.stopPropagation();
            onMergeRow(pr.number);
          }}
          disabled={mergeDisabled || !pr.html_url}
          title={mergeTitle}
          aria-label={`Merge PR #${pr.number}`}
          className="gh-btn-primary gh-btn py-0.5 text-xs"
        >
          {mergingThisRow ? <Loader2 size={14} className="animate-spin" /> : <GitMerge size={14} />}
          <span>Merge</span>
        </button>
        {spawnedSessionId ? (
          <div
            className="flex flex-col items-center justify-center gap-0.5 px-3 py-2 min-w-[5.5rem]"
            aria-label={`Session started for PR #${pr.number}`}
          >
            <CheckCircle2 size={20} className="text-emerald-400" aria-hidden />
            <span className="text-[10px] font-medium text-emerald-400/95 text-center leading-tight">
              Started
            </span>
            {typeof onOpenSession === 'function' && resolveAgentId && (
              <button
                type="button"
                onClick={(e: any) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onOpenSession(resolveAgentId, spawnedSessionId);
                }}
                className="text-[10px] text-blue-400 hover:text-blue-300 hover:underline mt-0.5"
              >
                Open chat
              </button>
            )}
          </div>
        ) : (
          <button
            type="button"
            onClick={(e: any) => {
              e.preventDefault();
              e.stopPropagation();
              onResolveRow(pr.number);
            }}
            disabled={resolveDisabled}
            title={resolveTitle}
            aria-label={`Resolve PR #${pr.number}`}
            className="gh-btn py-0.5 text-xs"
          >
            {resolvingThisRow ? (
              <Loader2 size={16} className="animate-spin text-gray-400" />
            ) : (
              <Wrench size={16} className="text-gray-400" />
            )}
            <span>Resolve PR</span>
          </button>
        )}
      </div>
    </div>
  );
}

// Detail view

function SectionHeader({ children }: any) {
  return (
    <h3 className="text-xs font-semibold text-gray-300 uppercase tracking-wider mt-6 mb-2">
      {children}
    </h3>
  );
}

function CheckRow({ chk, onRerunJob = null }: any) {
  const style = checkRowStyle(chk);
  const Icon = CHECK_ICONS[style.iconKey] || AlertCircle;
  const label = (chk.conclusion || chk.status || '').toLowerCase();
  const clickable = !!chk.html_url;
  const RowTag = clickable ? 'a' : 'div';
  const rowProps = clickable
    ? { href: chk.html_url, target: '_blank', rel: 'noopener noreferrer' }
    : {};
  const rerunnable = typeof onRerunJob === 'function' && chk.job_id && chk.status === 'completed';
  return (
    <RowTag
      {...rowProps}
      className={`flex items-center gap-3 py-2 px-2 border-b border-gray-800 ${
        clickable ? 'hover:bg-gray-800/40 transition-colors' : ''
      }`}
    >
      <Icon size={16} className={`flex-shrink-0 ${style.color}`} />
      <span className="flex-1 text-sm text-white truncate">{chk.name || 'unnamed'}</span>
      <span className="text-xs text-gray-500">{label}</span>
      {rerunnable && (
        <button
          type="button"
          onClick={(e: any) => {
            e.preventDefault();
            e.stopPropagation();
            onRerunJob(chk.job_id);
          }}
          title={`Re-run ${chk.job_id}`}
          data-testid={`check-rerun-${chk.job_id}`}
          className="p-1 rounded text-gray-500 hover:text-gray-200 transition-colors flex-shrink-0"
        >
          <RefreshCw size={12} />
        </button>
      )}
    </RowTag>
  );
}

function ReviewBlock({ review }: any) {
  const state = (review.state || '').toUpperCase();
  const colorClass = reviewStateColor(review.state);
  return (
    <div className="bg-gray-900 border border-gray-800 rounded-lg p-3 mb-2">
      <div className="flex items-center gap-2 mb-1">
        <span className="text-sm font-medium text-gray-300">@{review.user || 'unknown'}</span>
        <span className={`text-xs font-semibold ${colorClass}`}>{state || 'REVIEW'}</span>
        <span className="ml-auto text-xs text-gray-500">{relativePrTime(review.submitted_at)}</span>
      </div>
      {review.body && (
        <p className="text-sm text-gray-300 whitespace-pre-wrap line-clamp-6">{review.body}</p>
      )}
    </div>
  );
}

function CommentBlock({ comment }: any) {
  return (
    <div className="bg-gray-900 border border-gray-800 rounded-lg p-3 mb-2">
      <div className="flex items-center gap-2 mb-1">
        <span className="text-sm font-medium text-gray-300">@{comment.user || 'unknown'}</span>
        <span className="ml-auto text-xs text-gray-500">{relativePrTime(comment.created_at)}</span>
      </div>
      {comment.body && (
        <p className="text-sm text-gray-300 whitespace-pre-wrap line-clamp-8">{comment.body}</p>
      )}
    </div>
  );
}

function ActivityKindIcon({ kind }: any) {
  const common = 'flex-shrink-0 mt-0.5';
  switch (kind) {
    case 'opened':
      return <GitPullRequest size={16} className={`${common} text-blue-400`} aria-hidden />;
    case 'merged':
      return <GitMerge size={16} className={`${common} text-purple-400`} aria-hidden />;
    case 'commit':
      return <GitCommit size={16} className={`${common} text-gray-400`} aria-hidden />;
    case 'closed':
      return <XCircle size={16} className={`${common} text-red-400`} aria-hidden />;
    case 'review':
      return <Eye size={16} className={`${common} text-amber-400`} aria-hidden />;
    case 'comment':
      return <MessageSquare size={16} className={`${common} text-sky-400`} aria-hidden />;
    default:
      return <AlertCircle size={16} className={`${common} text-gray-500`} aria-hidden />;
  }
}

function ActivityTimelineRow({ item }: any) {
  const k = item.kind;
  const time =
    typeof item.at === 'string'
      ? relativePrTime(item.at)
      : item.atMs
        ? relativePrTime(new Date(item.atMs).toISOString())
        : '';

  if (k === 'opened') {
    const u = item.user ? `@${item.user}` : 'someone';
    return (
      <div className="min-w-0">
        <p className="text-sm text-gray-200">
          <span className="font-medium text-white">Opened</span> by {u}
          {time ? <span className="text-gray-500"> · {time}</span> : null}
        </p>
      </div>
    );
  }
  if (k === 'merged') {
    return (
      <p className="text-sm text-gray-200">
        <span className="font-medium text-white">Merged</span>
        {time ? <span className="text-gray-500"> · {time}</span> : null}
      </p>
    );
  }
  if (k === 'closed') {
    return (
      <p className="text-sm text-gray-200">
        <span className="font-medium text-white">Closed</span> without merging
        {time ? <span className="text-gray-500"> · {time}</span> : null}
      </p>
    );
  }
  if (k === 'commit' && item.commit) {
    const c = item.commit;
    return (
      <div className="flex items-center gap-3 min-w-0" data-testid="pr-activity-commit">
        <code className="text-[11px] text-gray-500 font-mono flex-shrink-0">
          {String(c.sha || '').slice(0, 8)}
        </code>
        <span className="text-sm text-gray-200 truncate min-w-0 flex-1" title={c.subject}>
          {c.subject}
        </span>
        {c.author ? <span className="text-xs text-gray-500 flex-shrink-0">{c.author}</span> : null}
        {time ? <span className="text-xs text-gray-600 flex-shrink-0">{time}</span> : null}
      </div>
    );
  }
  if (k === 'review' && item.review) {
    return <ReviewBlock review={item.review} />;
  }
  if (k === 'comment' && item.comment) {
    return <CommentBlock comment={item.comment} />;
  }
  return null;
}

function PrActivityTimeline({ pr, detail }: any) {
  const activity = buildPrActivityTimeline(pr, detail);
  if (!activity.length) {
    return <p className="text-sm text-gray-500">No recorded activity for this pull request.</p>;
  }
  return (
    <ul className="space-y-4">
      {activity.map((item: any) => (
        <li key={item.id} className="flex gap-3">
          <ActivityKindIcon kind={item.kind} />
          <div className="flex-1 min-w-0">
            <ActivityTimelineRow item={item} />
          </div>
        </li>
      ))}
    </ul>
  );
}

/**
 * Lazy-loaded "Files changed" section — works for GitHub and Hub PRs.
 * For native PRs, inline review comments render in the diff and lines
 * are commentable (hover "+").
 */
function PrFilesChanged({
  prUrl,
  inlineComments = [],
  onAddComment = null,
  onDeleteComment = null,
  onSetResolved = null,
}: any) {
  const [diff, setDiff] = useState<any>(null);
  const [error, setError] = useState<any>(null);

  useEffect(() => {
    setDiff(null);
    setError(null);
    if (!prUrl) return;
    try {
      api
        .getPrDiffText(prUrl)
        .then(setDiff)
        .catch((err: any) => setError(String(err?.message || err || 'Failed to load diff')));
    } catch (err: any) {
      setError(String(err?.message || err || 'Failed to load diff'));
    }
  }, [prUrl]);

  if (error) return <p className="text-sm text-red-400">{error}</p>;
  if (diff === null) {
    return (
      <p className="text-sm text-gray-500 flex items-center gap-2">
        <Loader2 size={14} className="animate-spin" /> Loading diff…
      </p>
    );
  }
  return (
    <FileDiffView
      patch={diff}
      emptyLabel="No file changes."
      comments={inlineComments}
      onAddComment={onAddComment}
      onDeleteComment={onDeleteComment}
      onSetResolved={onSetResolved}
    />
  );
}

function PrDetail({
  detail,
  onBack,
  onRefresh,
  refreshing,
  onResolve,
  resolving,
  onMerge,
  merging,
  agentId,
  spawnedSessionId,
  onOpenSession,
  projectId,
  onToast,
  onOpenCard,
  onOpenEpic,
  reviewAgentId,
}: any) {
  const pr = detail?.pr;
  const isNative = detail?.source === 'agenthub';
  const isOpen = (pr?.state || '').toLowerCase() === 'open';
  const isMerged = Boolean(pr?.merged_at);
  const editable = isNative && isOpen;
  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState('');
  const [editBody, setEditBody] = useState('');
  const [editBase, setEditBase] = useState('');
  const [saving, setSaving] = useState(false);
  const [closing, setClosing] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [reverting, setReverting] = useState(false);
  const [updatingBranch, setUpdatingBranch] = useState(false);
  const [confirmingRevert, setConfirmingRevert] = useState(false);
  const [togglingReview, setTogglingReview] = useState(false);
  const [dispatchingAgentReview, setDispatchingAgentReview] = useState(false);
  const [startingDiscussion, setStartingDiscussion] = useState(false);
  // Latched once an agent review is dispatched so the button reflects a
  // persistent "requested" state and cannot dispatch duplicates while the
  // reviewer is still working. This is only the OPTIMISTIC half — it bridges the
  // gap between the click and the durable server flag (`pr.agent_review_requested`)
  // landing. Durability across reloads / remounts / other clients comes from the
  // server flag, which this component ORs in below. Cleared when the reviewer
  // posts its verdict (a new review row appears) or when we switch to a different PR.
  const [agentReviewRequested, setAgentReviewRequested] = useState(false);
  const agentReviewReviewCount = useRef(0);
  const [togglingAutoMerge, setTogglingAutoMerge] = useState(false);
  const [reviewVerdict, setReviewVerdict] = useState('approved');
  const [reviewBody, setReviewBody] = useState('');
  const [submittingReview, setSubmittingReview] = useState(false);
  // Which review is showing its "Dismiss" reason box, the reason text, and
  // whether a dismiss request is in flight.
  const [dismissingId, setDismissingId] = useState<string | null>(null);
  const [dismissReason, setDismissReason] = useState('');
  const [dismissBusy, setDismissBusy] = useState(false);
  // A dismissed review renders collapsed (GitHub parity); this holds the id of
  // the one whose body the user chose to expand.
  const [expandedDismissedId, setExpandedDismissedId] = useState<string | null>(null);
  const [prTab, setPrTab] = useState<'conversation' | 'commits' | 'checks' | 'files'>(
    'conversation',
  );

  // PR environment (keyed by the PR, not a session). Shown when the PR's head
  // declares a `preview:` block in deploy.yaml and the PR is open.
  const previewAvailable = prPreviewAvailable(detail);
  // Start/Retry only on an open PR. A closed/merged PR can still show the
  // panel (its teardown failed and needs Retry teardown) but never starts.
  const canStartPreview = prPreviewCanStart(detail);
  // The latest `/preview/state` response ({ environment } | null).
  const [previewStateResp, setPreviewStateResp] = useState<any>(null);
  // True between the Enable click and the first snapshot, so we render loading
  // even though the server has not produced a snapshot row yet.
  const [previewPending, setPreviewPending] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const previewView = prPreviewViewState(previewStateResp, { pending: previewPending });
  const previewStatus = previewView.status;
  // The PR the UI is currently showing. A `/preview/state` request captures the
  // PR it was issued for; if this ref has moved on by the time it resolves, the
  // response is stale and must NOT mutate state (else it paints the previous
  // PR's link/failure onto the newly opened one).
  const currentPrRef = useRef<number | null>(pr?.number ?? null);

  // Reset preview UI when switching PRs so one PR's preview never bleeds into
  // the next.
  useEffect(() => {
    currentPrRef.current = pr?.number ?? null;
    setPreviewStateResp(null);
    setPreviewPending(false);
    setPreviewBusy(false);
  }, [pr?.number]);

  const refreshPreview = useCallback(async () => {
    if (!previewAvailable || !pr?.number) return null;
    const requested = pr.number;
    try {
      const res = await api.getNativePrPreviewState(projectId, requested);
      // Drop a response for a PR the user already navigated away from.
      if (requested !== currentPrRef.current) return null;
      setPreviewStateResp(res);
      if (res?.environment && res.environment.status !== 'stopped') setPreviewPending(false);
      return res;
    } catch {
      return null;
    }
  }, [previewAvailable, projectId, pr?.number]);

  const handleEnablePreview = useCallback(async () => {
    if (!pr?.number) return;
    // Capture the PR this operation is for; discard every UI mutation below if
    // the user has since navigated to another PR (else a late catch/finally
    // clears the new PR's pending/busy state).
    const requested = pr.number;
    setPreviewBusy(true);
    setPreviewPending(true);
    try {
      await api.startNativePrPreview(projectId, requested, {
        reason: `PR #${requested} environment`,
      });
      await refreshPreview();
    } catch (e: any) {
      if (requested !== currentPrRef.current) return;
      setPreviewPending(false);
      onToast?.(e?.message || 'Failed to start PR environment', 'error');
    } finally {
      if (requested === currentPrRef.current) setPreviewBusy(false);
    }
  }, [projectId, pr?.number, refreshPreview, onToast]);

  const handleStopPreview = useCallback(async () => {
    if (!pr?.number) return;
    const requested = pr.number;
    setPreviewBusy(true);
    try {
      await api.stopNativePrPreview(projectId, requested);
      if (requested === currentPrRef.current) setPreviewPending(false);
      await refreshPreview();
    } catch (e: any) {
      if (requested === currentPrRef.current) {
        onToast?.(e?.message || 'Failed to stop PR environment', 'error');
      }
    } finally {
      if (requested === currentPrRef.current) setPreviewBusy(false);
    }
  }, [projectId, pr?.number, refreshPreview, onToast]);

  // Environments behind wildcard ingress are private: open them with a
  // single-use member ticket. The tab is opened synchronously so the popup
  // blocker sees a user gesture. The plain URL is used only where access
  // links do not apply; any other failure closes the tab and says why.
  const handleOpenPreview = useCallback(
    (e: React.MouseEvent<HTMLAnchorElement>) => {
      const plainUrl = e.currentTarget.href;
      if (!pr?.number) return;
      const number = pr.number;
      e.preventDefault();
      const tab = window.open('', '_blank');
      if (tab) tab.opener = null;
      void resolvePrEnvironmentOpenUrl(
        () => api.openPrEnvironmentAccess(projectId, number),
        plainUrl,
      ).then((result) => {
        if ('error' in result) {
          tab?.close();
          onToast?.(`Could not open the PR environment: ${result.error}`, 'error');
          return;
        }
        if (tab) tab.location.href = result.url;
        else window.open(result.url, '_blank', 'noopener,noreferrer');
      });
    },
    [projectId, pr?.number, onToast],
  );

  // One polling loop per (PR, head): reads immediately, then re-reads after
  // every request settles, success or failure, so neither a transient error
  // nor an unchanged response can stop it. Fast while queued/building, slower
  // otherwise, so a server-side rebuild (new head) or teardown shows up
  // without a reload. A head change restarts it with an immediate read.
  // Polling never starts anything: environments start only from Start.
  const prHeadSha = detail?.headSha ?? null;
  const previewStatusRef = useRef(previewStatus);
  previewStatusRef.current = previewStatus;
  useEffect(() => {
    if (!previewAvailable || !pr?.number) return undefined;
    const requested = pr.number;
    return startPrEnvironmentPoller({
      fetchState: () => api.getNativePrPreviewState(projectId, requested),
      onState: (res: any) => {
        // The effect cleanup stops the poller on a PR switch; this guards the
        // window between a switch and that cleanup.
        if (requested !== currentPrRef.current) return;
        setPreviewStateResp(res);
        if (res?.environment && res.environment.status !== 'stopped') setPreviewPending(false);
      },
      nextDelayMs: () => prEnvironmentPollMs(previewStatusRef.current),
    });
  }, [previewAvailable, pr?.number, prHeadSha, projectId]);

  // Drop the "agent review requested" latch when we move to a different PR.
  useEffect(() => {
    setAgentReviewRequested(false);
  }, [pr?.number]);

  // A new review row (the reviewer posted its verdict) resolves the pending
  // agent review, so re-enable the button for a fresh request. The server clears
  // its durable flag on the same verdict, so both halves fall together.
  const reviewCount = Array.isArray(detail?.reviews) ? detail.reviews.length : 0;
  useEffect(() => {
    if (agentReviewRequested && reviewCount > agentReviewReviewCount.current) {
      setAgentReviewRequested(false);
    }
  }, [reviewCount, agentReviewRequested]);

  if (!pr) return null;

  // Durable server signal ORed with the optimistic local latch. Survives reloads,
  // remounts, and is visible to every client because it is derived server-side.
  const agentReviewPending = agentReviewRequested || Boolean(pr.agent_review_requested);
  const agentReviewProgress =
    prAgentReviewProgress(pr) ||
    (agentReviewRequested && isOpen
      ? { active: true, label: 'Reviewing', detail: 'Agent review in progress' }
      : null);

  const toastErr = (err: any) => {
    if (onToast) onToast(String(err?.message || err || 'Request failed'), 'error', 6000);
  };

  const handleClose = async () => {
    setClosing(true);
    try {
      await api.closePr(pr.html_url);
      if (onToast) onToast(`PR #${pr.number} closed.`, 'success', 4000);
      onRefresh();
    } catch (err: any) {
      toastErr(err);
    } finally {
      setClosing(false);
    }
  };

  const handleReopen = async () => {
    setReopening(true);
    try {
      await api.reopenNativePr(projectId, pr.number);
      if (onToast) onToast(`PR #${pr.number} reopened.`, 'success', 4000);
      onRefresh();
    } catch (err: any) {
      toastErr(err);
    } finally {
      setReopening(false);
    }
  };

  const handleUpdateBranch = async () => {
    setUpdatingBranch(true);
    try {
      const res = await api.updateNativePrBranch(projectId, pr.number);
      if (onToast) {
        onToast(
          `Merged ${pr.base} into ${pr.head} (${String(res?.headSha || '').slice(0, 7)}).`,
          'success',
          5000,
        );
      }
      onRefresh();
    } catch (err: any) {
      toastErr(err);
    } finally {
      setUpdatingBranch(false);
    }
  };

  // Two-step on purpose: reverting writes a commit to the base branch and
  // pushes it to the GitHub mirror, so it should not be one stray click away.
  const handleRevert = async () => {
    if (!confirmingRevert) {
      setConfirmingRevert(true);
      return;
    }
    setConfirmingRevert(false);
    setReverting(true);
    try {
      const res = await api.revertNativePr(projectId, pr.number);
      if (onToast) {
        onToast(
          `PR #${pr.number} reverted on ${pr.base} — commit ${String(res?.revertSha || '').slice(0, 7)}. The GitHub mirror is being updated.`,
          'success',
          6000,
        );
      }
      onRefresh();
    } catch (err: any) {
      toastErr(err);
    } finally {
      setReverting(false);
    }
  };

  const handleToggleAutoMerge = async (nextEnabled: boolean) => {
    setTogglingAutoMerge(true);
    try {
      if (isNative) {
        const res = await api.setNativePrAutoMerge(projectId, pr.number, nextEnabled);
        if (onToast) {
          onToast(
            res?.merged
              ? `PR #${pr.number} auto-merged — checks were already green.`
              : nextEnabled
                ? `Auto-merge armed for PR #${pr.number} — Agent Hub will merge once checks pass.`
                : `Auto-merge disabled for PR #${pr.number}.`,
            'success',
            4000,
          );
        }
      } else {
        await api.setPrAutoMerge(pr.html_url, nextEnabled, 'squash');
        if (onToast) {
          onToast(
            nextEnabled
              ? `Auto-merge armed for PR #${pr.number} — GitHub will merge once checks and reviews pass.`
              : `Auto-merge disabled for PR #${pr.number}.`,
            'success',
            4000,
          );
        }
      }
      onRefresh();
    } catch (err: any) {
      toastErr(err);
    } finally {
      setTogglingAutoMerge(false);
    }
  };

  // Human review: flip the review-request flag only (no agent dispatch).
  const handleToggleReviewRequest = async () => {
    setTogglingReview(true);
    try {
      await api.requestNativePrReview(projectId, pr.number, !pr.review_requested, 'human');
      onRefresh();
    } catch (err: any) {
      toastErr(err);
    } finally {
      setTogglingReview(false);
    }
  };

  // Agent review: dispatch the project Reviewer agent against this PR without
  // touching the human-review flag. Always a fresh request (no toggle).
  // Discuss opens a normal interactive session, so prefer a non-reviewer agent.
  const discussAgentId = reviewAgentId || agentId;
  const handleDiscuss = async () => {
    if (!discussAgentId || startingDiscussion) return;
    setStartingDiscussion(true);
    try {
      const res = await api.discussPR(projectId, pr.number, discussAgentId);
      onOpenSession?.(res.agentId, res.sessionId);
    } catch (err: any) {
      toastErr(err);
    } finally {
      setStartingDiscussion(false);
    }
  };

  const handleRequestAgentReview = async () => {
    setDispatchingAgentReview(true);
    try {
      if (!isNative) {
        const res = await api.requestPrReviewSession(projectId, pr.number, reviewAgentId);
        onOpenSession?.(res.agentId, res.sessionId);
        return;
      }
      const res = await api.requestNativePrReview(projectId, pr.number, true, 'agent');
      // Latch the requested state only when a review is genuinely pending — either
      // this call dispatched one, or one was already in flight (the server-side
      // atomic claim rejected a concurrent dispatch). If no reviewer agent is
      // configured or its engine is unavailable, the dispatch no-ops and no
      // durable flag or verdict will ever arrive — latching there would leave the
      // button falsely "requested" forever, so we surface an error instead.
      const alreadyInFlight = res?.agent_review_reason === 'already_in_flight';
      if (res?.agent_review_dispatched || alreadyInFlight) {
        agentReviewReviewCount.current = Array.isArray(detail?.reviews) ? detail.reviews.length : 0;
        setAgentReviewRequested(true);
        if (onToast) {
          onToast(
            alreadyInFlight ? 'Agent review already in progress' : 'Agent review requested',
            'success',
            4000,
          );
        }
      } else if (onToast) {
        onToast('No reviewer agent is available to review this PR.', 'error', 6000);
      }
      onRefresh();
    } catch (err: any) {
      toastErr(err);
    } finally {
      setDispatchingAgentReview(false);
    }
  };

  // Re-run the backing CI run (all jobs, or one) — GitHub's re-run UX.
  // `ci_run` only points at re-runnable push/pr-ci runs; `checks_run` is the
  // latest run for the head regardless of trigger (Finalize included) and
  // carries job rows so the expandable Run → Job → Step detail renders on the
  // PR page — not just the flat check list. Fall back to ci_run for older
  // server payloads that predate checks_run.
  const ciRun = detail?.ci_run ?? null;
  const displayRun = detail?.checks_run ?? ciRun;
  // Re-run / stop affordances stay gated to the re-runnable push/pr-ci run.
  // For a Finalize run (displayRun present, ci_run null) the detailed view
  // renders read-only — finalize re-runs go through the Finalize flow.
  const isRerunTarget = Boolean(ciRun && displayRun && ciRun.id === displayRun.id);
  const ciRerunnable = isNative && ciRun && ciRun.status !== 'queued' && ciRun.status !== 'running';
  const handleRerunChecks = async (jobId?: any) => {
    try {
      await api.rerunCiRun(projectId, ciRun.id, jobId);
      if (onToast) {
        onToast(jobId ? `Re-running ${jobId}…` : 'Re-running all checks…', 'success', 4000);
      }
      // Give the queued run a beat to appear, then refresh; the live
      // polling takes over once checks show as in progress.
      setTimeout(() => onRefresh(), 1500);
    } catch (err: any) {
      toastErr(err);
    }
  };

  const handleStopCiRun = async () => {
    if (!ciRun?.id) return;
    try {
      await api.cancelFinalizeRun(projectId, ciRun.id);
      if (onToast) onToast('Stopping all jobs…', 'success', 4000);
      setTimeout(() => onRefresh(), 1500);
    } catch (err: any) {
      toastErr(err);
    }
  };

  const handleSubmitReview = async () => {
    if (reviewVerdict === 'commented' && !reviewBody.trim()) return;
    setSubmittingReview(true);
    try {
      await api.submitNativePrReview(projectId, pr.number, {
        state: reviewVerdict,
        body: reviewBody,
      });
      setReviewBody('');
      if (onToast) onToast('Review submitted.', 'success', 4000);
      onRefresh();
    } catch (err: any) {
      toastErr(err);
    } finally {
      setSubmittingReview(false);
    }
  };

  const handleDismissReview = async (reviewId: string) => {
    const reason = dismissReason.trim();
    if (!reason) return;
    setDismissBusy(true);
    try {
      await api.dismissNativePrReview(projectId, pr.number, reviewId, reason);
      setDismissingId(null);
      setDismissReason('');
      if (onToast) onToast('Review dismissed.', 'success', 4000);
      onRefresh();
    } catch (err: any) {
      toastErr(err);
    } finally {
      setDismissBusy(false);
    }
  };

  const startEdit = () => {
    setEditTitle(pr.title || '');
    setEditBody(pr.body || '');
    setEditBase(pr.base || 'main');
    setEditing(true);
  };

  const saveEdit = async () => {
    if (!editTitle.trim()) return;
    const nextBase = editBase.trim();
    if (!nextBase) return;
    if (nextBase === pr.head) {
      if (onToast) onToast('Base branch cannot equal the head branch.', 'error');
      return;
    }
    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        title: editTitle.trim(),
        body: editBody,
      };
      // Only send baseBranch when it actually changed — a no-op retarget is
      // harmless server-side but this keeps the request minimal.
      if (nextBase !== (pr.base || 'main')) payload.baseBranch = nextBase;
      await api.updateNativePr(projectId, pr.number, payload);
      setEditing(false);
      onRefresh();
    } catch (err: any) {
      if (onToast) onToast(String(err?.message || err || 'Failed to save'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const checksSummary = summarizeChecks(detail.checks);
  const cBadge = checksBadge(checksSummary);
  const reviewState = summarizeReviews(detail.reviews);
  const rBadge = reviewsBadge(reviewState);
  const mBadge = mergeableBadge(pr.mergeable);

  const resolveDisabled = resolving || !agentId;
  const resolveTitle = !agentId
    ? 'No agents configured'
    : resolving
      ? 'Resolving…'
      : 'Bring this PR into a session — resolve conflicts, tests, and review feedback, then auto-push';

  const mergeState = mergeButtonState(pr);
  const mergeDisabled = merging || !mergeState.enabled || !pr.html_url;
  const mergeTitle = merging
    ? 'Merging…'
    : !pr.html_url
      ? 'No PR URL available'
      : mergeState.reason;

  const updateBranch = updateBranchButtonState(pr, { isNative });

  const autoMergeState = autoMergeToggleState(pr, { isNative });
  const autoMergeTitle = togglingAutoMerge
    ? 'Updating auto-merge…'
    : autoMergeState.enabled
      ? `${autoMergeState.reason} — click to disable`
      : autoMergeState.reason;

  return (
    <div className="w-full">
      <div className="flex items-start justify-between gap-3 mb-2 flex-wrap">
        {editing ? null : (
          <h1 className="text-2xl font-semibold leading-8 text-gh-fg min-w-0">
            {pr.title} <span className="text-gh-muted font-medium">#{pr.number}</span>
          </h1>
        )}
        <div className="flex items-center gap-2 flex-wrap ml-auto">
          <button type="button" onClick={onBack} aria-label="Back to list" className="gh-btn">
            <ArrowLeft size={16} />
            Back
          </button>
          {spawnedSessionId ? (
            <div className="flex items-center gap-2 text-sm text-emerald-400/95">
              <CheckCircle2 size={16} className="flex-shrink-0" aria-hidden />
              <span>Session started</span>
              {typeof onOpenSession === 'function' && agentId && (
                <button
                  type="button"
                  onClick={() => onOpenSession(agentId, spawnedSessionId)}
                  className="text-blue-400 hover:text-blue-300 hover:underline"
                >
                  Open chat
                </button>
              )}
            </div>
          ) : (
            <button
              type="button"
              onClick={onResolve}
              disabled={resolveDisabled}
              title={resolveTitle}
              className="flex items-center gap-1.5 text-sm text-gray-400 hover:text-gray-200 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {resolving ? <Loader2 size={14} className="animate-spin" /> : <Wrench size={14} />}
              Resolve PR
            </button>
          )}
          <button
            type="button"
            onClick={handleDiscuss}
            disabled={startingDiscussion || !discussAgentId}
            title={
              !discussAgentId
                ? 'No agents configured'
                : 'Open a chat session with this PR loaded, including its running PR environment if there is one'
            }
            data-testid="pr-discuss-button"
            className="flex items-center gap-1.5 text-sm text-gray-400 hover:text-gray-200 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {startingDiscussion ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <MessageSquare size={14} />
            )}
            Discuss
          </button>
          {isOpen && (
            <button
              type="button"
              onClick={handleRequestAgentReview}
              disabled={
                dispatchingAgentReview || agentReviewPending || (!isNative && !reviewAgentId)
              }
              title={
                !isNative
                  ? 'Review in a private chat session. Nothing is pushed or posted to GitHub.'
                  : agentReviewPending
                    ? 'Agent review in progress — the Reviewer agent is working on this PR'
                    : 'Request an agent review — dispatches the project Reviewer agent against this PR'
              }
              data-testid="pr-request-agent-review-button"
              className="flex items-center gap-1.5 text-sm text-sky-300 hover:text-sky-100 transition-colors disabled:opacity-50"
            >
              {dispatchingAgentReview ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <Bot size={14} />
              )}
              {agentReviewPending ? 'Agent review in progress' : 'Request Agent Review'}
            </button>
          )}
          {isNative && isOpen && (
            <button
              type="button"
              onClick={handleToggleReviewRequest}
              disabled={togglingReview}
              title={
                pr.review_requested
                  ? 'Clear the human review-request flag'
                  : 'Flag this PR for human review'
              }
              data-testid="pr-request-review-button"
              className="flex items-center gap-1.5 text-sm text-amber-300 hover:text-amber-100 transition-colors disabled:opacity-50"
            >
              {togglingReview ? <Loader2 size={14} className="animate-spin" /> : <Eye size={14} />}
              {pr.review_requested ? 'Human review requested' : 'Request Human Review'}
            </button>
          )}
          {updateBranch.visible && (
            <button
              type="button"
              onClick={handleUpdateBranch}
              disabled={updatingBranch || !updateBranch.enabled}
              title={updatingBranch ? 'Updating branch…' : updateBranch.reason}
              data-testid="pr-update-branch-button"
              className="flex items-center gap-1.5 text-sm text-sky-300 hover:text-sky-100 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {updatingBranch ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <GitBranch size={14} />
              )}
              {updateBranch.label}
            </button>
          )}
          {isOpen && (
            <button
              type="button"
              onClick={handleClose}
              disabled={closing || !pr.html_url}
              title="Close this PR without merging"
              data-testid="pr-close-button"
              className="flex items-center gap-1.5 text-sm text-red-300 hover:text-red-100 transition-colors disabled:opacity-50"
            >
              {closing ? <Loader2 size={14} className="animate-spin" /> : <XCircle size={14} />}
              Close
            </button>
          )}
          {isNative && !isOpen && !isMerged && (
            <button
              type="button"
              onClick={handleReopen}
              disabled={reopening}
              title="Reopen this PR"
              data-testid="pr-reopen-button"
              className="flex items-center gap-1.5 text-sm text-emerald-300 hover:text-emerald-100 transition-colors disabled:opacity-50"
            >
              {reopening ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
              Reopen
            </button>
          )}
          {isNative && isMerged && !pr.reverted && (
            <button
              type="button"
              onClick={handleRevert}
              onBlur={() => setConfirmingRevert(false)}
              disabled={reverting}
              title={`Commit the inverse of this merge on ${pr.base} and push it to the GitHub mirror. History is not rewritten — a revert commit is added.`}
              data-testid="pr-revert-button"
              className="flex items-center gap-1.5 text-sm text-amber-300 hover:text-amber-100 transition-colors disabled:opacity-50"
            >
              {reverting ? <Loader2 size={14} className="animate-spin" /> : <Undo2 size={14} />}
              {confirmingRevert ? `Revert on ${pr.base}?` : 'Revert'}
            </button>
          )}
          {pr.reverted && (
            <span
              data-testid="pr-reverted-note"
              title={
                pr.revert_sha
                  ? `Reverted by commit ${pr.revert_sha}${pr.reverted_by ? ` (${pr.reverted_by})` : ''}`
                  : undefined
              }
              className="flex items-center gap-1.5 text-sm text-amber-300/90"
            >
              <Undo2 size={14} />
              Reverted
            </span>
          )}
          {autoMergeState.available && (
            <button
              type="button"
              onClick={() => handleToggleAutoMerge(!autoMergeState.enabled)}
              disabled={togglingAutoMerge}
              title={autoMergeTitle}
              aria-pressed={autoMergeState.enabled}
              data-testid="pr-auto-merge-toggle"
              className={`flex items-center gap-1.5 text-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                autoMergeState.enabled
                  ? 'text-emerald-300 hover:text-emerald-100'
                  : 'text-gray-400 hover:text-gray-200'
              }`}
            >
              {togglingAutoMerge ? (
                <Loader2 size={14} className="animate-spin" />
              ) : autoMergeState.enabled ? (
                <Zap size={14} />
              ) : (
                <ZapOff size={14} />
              )}
              {autoMergeState.enabled ? 'Auto-merge on' : 'Auto-merge'}
            </button>
          )}
          {autoMergeState.available && isNative && (
            <ScheduleAutoMergeButton
              projectId={projectId}
              prNumber={pr.number}
              scheduledAt={pr.auto_merge_at}
              onChanged={onRefresh}
              onToast={onToast}
            />
          )}
          {isOpen && (
            <button
              type="button"
              onClick={onMerge}
              disabled={mergeDisabled}
              title={mergeTitle}
              aria-label={`Merge PR #${pr.number}`}
              className="flex items-center gap-1.5 text-sm text-emerald-300 hover:text-emerald-100 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {merging ? (
                <Loader2 size={14} className="animate-spin text-emerald-300" />
              ) : (
                <GitMerge size={14} className="text-emerald-300" />
              )}
              Merge
            </button>
          )}
          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshing}
            className="flex items-center gap-1.5 text-sm text-gray-400 hover:text-gray-200 transition-colors disabled:opacity-50"
          >
            <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} />
            Refresh
          </button>
        </div>
      </div>

      <div className="flex items-center gap-2 flex-wrap mb-4">
        <span
          className={`inline-flex items-center gap-1 px-2.5 py-[3px] rounded-full text-sm font-medium ${
            isMerged ? 'gh-state-merged' : isOpen ? 'gh-state-open' : 'gh-state-closed'
          }`}
        >
          {isMerged ? <GitMerge size={14} /> : <GitPullRequest size={14} />}
          {isMerged ? 'Merged' : isOpen ? 'Open' : 'Closed'}
        </span>
        <span className="text-sm text-gh-muted">
          <span className="font-semibold text-gh-fg">{pr.user || 'someone'}</span>
          {isMerged ? ' merged' : isOpen ? ' wants to merge' : ' wanted to merge'}
          {Array.isArray(detail.commits) && detail.commits.length
            ? ` ${detail.commits.length} commit${detail.commits.length === 1 ? '' : 's'}`
            : ''}{' '}
          into{' '}
          <code className="text-[12px] bg-gray-800 text-sky-300 px-1.5 py-0.5 rounded-md border border-gray-700">
            {pr.base || 'main'}
          </code>{' '}
          from{' '}
          <code className="text-[12px] bg-gray-800 text-sky-300 px-1.5 py-0.5 rounded-md border border-gray-700">
            {pr.head}
          </code>
          {pr.head ? <CopyBranchButton branch={pr.head} className="ml-1" /> : null}
        </span>
      </div>

      {isNative && projectId && pr.number ? (
        <HubChatBacklinks kind="pr" targetId={`${projectId}#${pr.number}`} className="mb-4" />
      ) : null}

      {agentReviewProgress && (
        <div
          role="status"
          data-testid="pr-agent-review-in-progress-banner"
          className="mb-4 flex items-center gap-2 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-sm text-sky-200"
        >
          <Loader2 size={14} className="animate-spin text-sky-300 flex-shrink-0" aria-hidden />
          <span>
            {agentReviewProgress.detail}. The verdict will appear in the conversation when the
            Reviewer agent finishes.
          </span>
        </div>
      )}

      {isNative ? (
        <PullIntentPanel
          projectId={projectId}
          prNumber={pr.number}
          onOpenSession={typeof onOpenSession === 'function' ? onOpenSession : undefined}
          className="mb-4 rounded-lg border border-gray-800"
        />
      ) : null}

      {/* Evidence from the session behind this PR, shown before any diff. */}
      {isNative ? (
        <PullVerificationEvidence
          projectId={projectId}
          prNumber={pr.number}
          reloadKey={pr.updated_at}
          className="mb-4 rounded-lg border border-gray-800"
        />
      ) : null}

      <nav className="gh-underline-nav mb-4" aria-label="Pull request">
        {(
          [
            [
              'conversation',
              'Conversation',
              (detail.comments?.length || 0) + (detail.reviews?.length || 0),
            ],
            ['commits', 'Commits', Array.isArray(detail.commits) ? detail.commits.length : null],
            ['checks', 'Checks', Array.isArray(detail.checks) ? detail.checks.length : null],
            ['files', 'Files changed', pr.changed_files ?? null],
          ] as const
        ).map(([key, label, count]) => (
          <button
            key={key}
            type="button"
            className={`gh-underline-nav-item ${prTab === key ? 'is-active' : ''}`}
            aria-current={prTab === key ? 'page' : undefined}
            data-testid={`pr-tab-${key}`}
            onClick={() => setPrTab(key)}
          >
            {label}
            {count != null && count > 0 ? <span className="gh-counter">{count}</span> : null}
          </button>
        ))}
      </nav>

      {previewAvailable && (
        <div
          data-testid="pr-preview-panel"
          className="mb-3 rounded-lg border border-gray-700/70 bg-gray-800/40 px-3 py-2"
        >
          <div className="flex items-center gap-2 flex-wrap">
            <Eye size={14} className="text-sky-300" />
            <span className="text-sm font-medium text-gray-200">PR environment</span>

            {previewView.status === 'idle' && (
              <>
                {previewView.reason && (
                  <span data-testid="pr-preview-stopped" className="text-xs text-gray-500">
                    {previewView.reason}
                  </span>
                )}
                {previewView.cleanupPending && (
                  <button
                    type="button"
                    data-testid="pr-preview-retry-teardown"
                    onClick={handleStopPreview}
                    disabled={previewBusy}
                    className="flex items-center gap-1.5 text-sm text-amber-300 hover:text-amber-100 transition-colors disabled:opacity-50"
                  >
                    <RefreshCw size={14} className={previewBusy ? 'animate-spin' : ''} />
                    Retry teardown
                  </button>
                )}
                {canStartPreview && (
                  <button
                    type="button"
                    data-testid="pr-preview-enable"
                    onClick={handleEnablePreview}
                    disabled={previewBusy}
                    className="ml-auto flex items-center gap-1.5 text-sm text-sky-300 hover:text-sky-100 transition-colors disabled:opacity-50"
                  >
                    {previewBusy ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : (
                      <Eye size={14} />
                    )}
                    Start environment
                  </button>
                )}
              </>
            )}

            {previewView.status === 'loading' && (
              <>
                <span
                  data-testid="pr-preview-loading"
                  className="flex items-center gap-1.5 text-sm text-amber-300"
                >
                  <Loader2 size={14} className="animate-spin" />
                  {previewView.label}
                </span>
                <button
                  type="button"
                  data-testid="pr-preview-stop"
                  onClick={handleStopPreview}
                  disabled={previewBusy}
                  className="ml-auto flex items-center gap-1.5 text-sm text-gray-400 hover:text-gray-200 transition-colors disabled:opacity-50"
                >
                  <X size={14} />
                  Stop
                </button>
              </>
            )}

            {previewView.status === 'ready' && (
              <>
                {previewView.url ? (
                  <a
                    data-testid="pr-preview-link"
                    href={previewView.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={handleOpenPreview}
                    className="flex items-center gap-1.5 text-sm text-emerald-300 hover:text-emerald-100 transition-colors"
                  >
                    <ExternalLink size={14} />
                    {previewView.url}
                  </a>
                ) : (
                  <span className="text-sm text-emerald-300">{previewView.label}</span>
                )}
                <button
                  type="button"
                  data-testid="pr-preview-stop"
                  onClick={handleStopPreview}
                  disabled={previewBusy}
                  className="ml-auto flex items-center gap-1.5 text-sm text-gray-400 hover:text-gray-200 transition-colors disabled:opacity-50"
                >
                  <X size={14} />
                  Tear down
                </button>
              </>
            )}

            {previewView.status === 'failed' && canStartPreview && (
              <button
                type="button"
                data-testid="pr-preview-retry"
                onClick={handleEnablePreview}
                disabled={previewBusy}
                className="ml-auto flex items-center gap-1.5 text-sm text-sky-300 hover:text-sky-100 transition-colors disabled:opacity-50"
              >
                <RefreshCw size={14} className={previewBusy ? 'animate-spin' : ''} />
                Retry
              </button>
            )}
          </div>

          {/* Independent of build status: stopping or failing does not revoke
              links, so they stay manageable here. */}
          {pr?.number ? (
            <PrEnvironmentShareLinks projectId={projectId} prNumber={pr.number} onToast={onToast} />
          ) : null}

          {previewView.status === 'failed' && (
            <div
              data-testid="pr-preview-error"
              className="mt-1.5 flex items-start gap-1.5 text-xs text-rose-300"
            >
              <XCircle size={13} className="mt-0.5 shrink-0" />
              <span className="break-words">{previewView.reason}</span>
            </div>
          )}

          {previewView.logTail.length > 0 && (
            <details data-testid="pr-preview-logs" className="mt-1.5">
              <summary className="cursor-pointer text-xs text-gray-400 hover:text-gray-200">
                Logs ({previewView.logTail.length} lines)
              </summary>
              <pre className="mt-1 max-h-48 overflow-auto rounded bg-gray-900/70 p-2 text-[11px] leading-snug text-gray-300 whitespace-pre-wrap">
                {previewView.logTail.slice(-50).join('\n')}
              </pre>
            </details>
          )}
        </div>
      )}

      {!previewAvailable && pr?.number ? (
        <div data-testid="pr-share-links-orphan" className="mb-3">
          <PrEnvironmentShareLinks
            projectId={projectId}
            prNumber={pr.number}
            onToast={onToast}
            showWhenEmpty={false}
          />
        </div>
      ) : null}

      {editable && !editing && (
        <button
          type="button"
          onClick={startEdit}
          title="Edit title and description"
          data-testid="pr-edit-button"
          className="mb-2 gh-btn"
        >
          <Pencil size={13} />
          Edit
        </button>
      )}
      {editing ? (
        <div className="space-y-2 mb-2" data-testid="pr-edit-form">
          <input
            value={editTitle}
            onChange={(e: any) => setEditTitle(e.target.value)}
            className="w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-lg font-semibold text-white focus:outline-none focus:border-gray-600"
            placeholder="PR title"
          />
          <textarea
            value={editBody}
            onChange={(e: any) => setEditBody(e.target.value)}
            rows={10}
            className="w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 font-mono focus:outline-none focus:border-gray-600"
            placeholder="Description (markdown)"
          />
          <label className="flex items-center gap-2 text-xs text-gray-400">
            <span className="shrink-0">Base branch</span>
            <code className="bg-gray-800/60 px-1 rounded text-gray-300">{pr.head}</code>
            <span aria-hidden>→</span>
            <input
              value={editBase}
              onChange={(e: any) => setEditBase(e.target.value)}
              data-testid="pr-edit-base"
              className="flex-1 bg-gray-900 border border-gray-700 rounded-lg px-2 py-1 text-xs text-gray-200 font-mono focus:outline-none focus:border-gray-600"
              placeholder="main"
            />
          </label>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={saveEdit}
              disabled={saving || !editTitle.trim()}
              data-testid="pr-edit-save"
              className="flex items-center gap-1.5 text-sm bg-emerald-600 hover:bg-emerald-500 disabled:bg-gray-700 disabled:text-gray-500 text-white px-3 py-1.5 rounded-lg transition-colors"
            >
              {saving ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
              Save
            </button>
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="flex items-center gap-1.5 text-sm text-gray-400 hover:text-gray-200 px-3 py-1.5 transition-colors"
            >
              <X size={13} />
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {prTab === 'conversation' && (
        <>
          <div className="text-xs text-gray-400">
            {pr.user ? `@${pr.user}` : 'unknown'}
            {pr.created_at ? ` opened ${relativePrTime(pr.created_at)}` : ''}
          </div>
          {pr.head && (
            <div className="text-xs text-gray-400 mt-0.5">
              <code className="bg-gray-800/60 px-1 rounded">{pr.head}</code>
              <CopyBranchButton branch={pr.head} size={11} className="mx-0.5" /> →{' '}
              <code className="bg-gray-800/60 px-1 rounded">{pr.base || 'main'}</code>
            </div>
          )}
          <div className="text-xs text-gray-400 tabular-nums mt-1">{diffSummary(pr)}</div>
          {pr.linked_card && (
            <button
              type="button"
              onClick={() => onOpenCard && onOpenCard(pr.linked_card.id)}
              disabled={typeof onOpenCard !== 'function'}
              title="Open the kanban board"
              data-testid="pr-detail-linked-card"
              className="mt-2 inline-flex items-center gap-1.5 text-xs text-sky-300 hover:text-sky-100 bg-sky-500/10 hover:bg-sky-500/20 px-2 py-1 rounded-lg transition-colors disabled:cursor-default disabled:hover:bg-sky-500/10"
            >
              <SquareKanban size={12} />
              <span className="truncate max-w-[28rem]">{pr.linked_card.title}</span>
            </button>
          )}
          {pr.linked_epic && (
            <div>
              <LinkedEpicChip epic={pr.linked_epic} onOpenEpic={onOpenEpic} prNumber={pr.number} />
            </div>
          )}

          {Array.isArray(pr.labels) && pr.labels.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-1">
              {pr.labels.map((l: any) => (
                <span
                  key={l.name}
                  className="px-1.5 py-0.5 text-[10px] text-gray-300 bg-gray-800 rounded"
                >
                  {l.name}
                </span>
              ))}
            </div>
          )}

          {/* External link only for real GitHub URLs — native PR URLs are
            in-app client routes with nothing external to open. */}
          {pr.html_url && /^https?:\/\//i.test(pr.html_url) && (
            <a
              href={pr.html_url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 mt-4 text-sm text-blue-400 hover:text-blue-300 bg-gray-800/50 hover:bg-gray-800 px-3 py-1.5 rounded-lg transition-colors"
            >
              <ExternalLink size={14} />
              Open on GitHub
            </a>
          )}

          {!editing && pr.body && (
            <>
              <SectionHeader>Description</SectionHeader>
              <div
                className="markdown-content text-sm text-gray-300 break-words bg-gray-900/40 border border-gray-800 rounded-lg p-3"
                data-testid="pr-description"
              >
                <MarkdownContent content={pr.body} />
              </div>
            </>
          )}

          {/* Summary strip: checks + reviews + mergeable */}
          <div className="flex flex-wrap gap-2 mt-5">
            {pr.finalize_validated && (
              <Badge
                label="✓ Validated by Finalize"
                color="text-emerald-300"
                bg="bg-emerald-500/15"
                title="This exact commit already passed review and CI checks in its Finalize run — PR-level CI is skipped."
              />
            )}
            <Badge label={cBadge.label} color={cBadge.color} bg={cBadge.bg} />
            <Badge label={rBadge.label} color={rBadge.color} bg={rBadge.bg} />
            {mBadge.show && (
              <Badge
                label={mBadge.label}
                color={mBadge.good ? 'text-emerald-400' : 'text-red-400'}
                bg={mBadge.good ? 'bg-emerald-500/10' : 'bg-red-500/10'}
              />
            )}
          </div>

          {isNative && (
            <>
              <SectionHeader>Reviews</SectionHeader>
              {pr.review_requested && (
                <p className="text-xs text-amber-300 mb-2" data-testid="pr-review-requested-hint">
                  Review requested{pr.review_requested_by ? ` by ${pr.review_requested_by}` : ''} —
                  awaiting a verdict.
                </p>
              )}
              {(!detail.reviews || detail.reviews.length === 0) && (
                <p className="text-sm text-gray-500 mb-2">No reviews yet.</p>
              )}
              {Array.isArray(detail.reviews) && detail.reviews.length > 0 && (
                <div className="space-y-2 mb-3" data-testid="pr-reviews-list">
                  {detail.reviews.map((r: any) => {
                    const stateUpper = String(r.state || '').toUpperCase();
                    // GitHub only lets you dismiss a verdict; a comment review
                    // has none. Dismiss stays available on closed/merged PRs.
                    const canDismiss =
                      isNative &&
                      !r.dismissed &&
                      (stateUpper === 'APPROVED' || stateUpper === 'CHANGES_REQUESTED');
                    return (
                      <div
                        key={r.id}
                        data-testid="pr-review-item"
                        className={`border rounded-lg p-3 ${
                          r.dismissed
                            ? 'bg-gray-900/20 border-gray-800/60 opacity-70'
                            : 'bg-gray-900/40 border-gray-800'
                        }`}
                      >
                        <div className="flex items-center gap-2 text-xs">
                          <span className="text-gray-300 font-medium">@{r.user || 'unknown'}</span>
                          <span
                            className={
                              r.dismissed ? 'text-gray-500 line-through' : reviewStateColor(r.state)
                            }
                          >
                            {String(r.state || '')
                              .toLowerCase()
                              .replace('_', ' ')}
                          </span>
                          {r.dismissed && (
                            <span
                              className="text-gray-400 bg-gray-800/80 rounded px-1.5 py-0.5"
                              data-testid="pr-review-dismissed-badge"
                            >
                              dismissed
                            </span>
                          )}
                          <span className="ml-auto text-gray-600">
                            {relativePrTime(r.submitted_at)}
                          </span>
                          {canDismiss && (
                            <button
                              type="button"
                              onClick={() => {
                                setDismissingId(r.id);
                                setDismissReason('');
                              }}
                              data-testid="pr-review-dismiss"
                              className="text-gray-400 hover:text-gray-200 transition-colors"
                            >
                              Dismiss
                            </button>
                          )}
                        </div>
                        {/* A dismissed review collapses to its dismissal note;
                          the original body is hidden behind a Show toggle so a
                          long, superseded review no longer fills the page. */}
                        {r.body && (!r.dismissed || expandedDismissedId === r.id) && (
                          <pre
                            className="text-sm text-gray-300 whitespace-pre-wrap font-sans mt-1.5"
                            data-testid="pr-review-body"
                          >
                            {r.body}
                          </pre>
                        )}
                        {r.dismissed && r.dismissal_reason && (
                          <p
                            className="text-xs text-gray-500 mt-1.5 italic"
                            data-testid="pr-review-dismissal-reason"
                          >
                            Dismissed{r.dismissed_by ? ` by @${r.dismissed_by}` : ''}:{' '}
                            {r.dismissal_reason}
                          </p>
                        )}
                        {r.dismissed && r.body && (
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedDismissedId((cur: string | null) =>
                                cur === r.id ? null : r.id,
                              )
                            }
                            data-testid="pr-review-toggle-body"
                            className="text-xs text-gray-500 hover:text-gray-300 mt-1 transition-colors"
                          >
                            {expandedDismissedId === r.id ? 'Hide review' : 'Show dismissed review'}
                          </button>
                        )}
                        {dismissingId === r.id && (
                          <div className="mt-2 space-y-2" data-testid="pr-review-dismiss-form">
                            <textarea
                              value={dismissReason}
                              onChange={(e: any) => setDismissReason(e.target.value)}
                              rows={2}
                              autoFocus
                              placeholder="Why are you dismissing this review? (required)"
                              className="w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 focus:outline-none focus:border-gray-600"
                            />
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => handleDismissReview(r.id)}
                                disabled={dismissBusy || !dismissReason.trim()}
                                data-testid="pr-review-dismiss-confirm"
                                className="flex items-center gap-1.5 text-sm bg-gray-700 hover:bg-gray-600 disabled:bg-gray-800 disabled:text-gray-500 text-gray-100 px-3 py-1.5 rounded-lg transition-colors"
                              >
                                {dismissBusy && <Loader2 size={13} className="animate-spin" />}
                                Dismiss review
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setDismissingId(null);
                                  setDismissReason('');
                                }}
                                className="text-sm text-gray-400 hover:text-gray-200 px-2 py-1.5 transition-colors"
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Autofix — hand the PR (incl. review feedback) to an agent. */}
              {isOpen && (
                <button
                  type="button"
                  onClick={onResolve}
                  disabled={resolveDisabled}
                  title={
                    resolveTitle === 'Resolving…'
                      ? resolveTitle
                      : 'Spawn a session to address the review feedback, conflicts, or failing checks, then auto-push the fix to this PR'
                  }
                  data-testid="pr-autofix-button"
                  className="flex items-center gap-1.5 text-sm bg-gray-800 hover:bg-gray-700 text-gray-200 px-3 py-1.5 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed mb-3"
                >
                  {resolving ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <Wrench size={14} />
                  )}
                  Autofix from review
                </button>
              )}

              {/* Review composer */}
              {isOpen && (
                <div
                  className="bg-gray-900/40 border border-gray-800 rounded-lg p-3 space-y-2"
                  data-testid="pr-review-composer"
                >
                  <div className="flex items-center gap-2">
                    <select
                      value={reviewVerdict}
                      onChange={(e: any) => setReviewVerdict(e.target.value)}
                      className="bg-gray-900 border border-gray-700 rounded-lg px-2 py-1.5 text-sm text-gray-200 focus:outline-none focus:border-gray-600"
                      data-testid="pr-review-verdict"
                    >
                      <option value="approved">Approve</option>
                      <option value="changes_requested">Request changes</option>
                      <option value="commented">Comment</option>
                    </select>
                    <button
                      type="button"
                      onClick={handleSubmitReview}
                      disabled={
                        submittingReview || (reviewVerdict === 'commented' && !reviewBody.trim())
                      }
                      data-testid="pr-review-submit"
                      className="flex items-center gap-1.5 text-sm bg-emerald-600 hover:bg-emerald-500 disabled:bg-gray-700 disabled:text-gray-500 text-white px-3 py-1.5 rounded-lg transition-colors"
                    >
                      {submittingReview ? (
                        <Loader2 size={13} className="animate-spin" />
                      ) : (
                        <CheckCircle2 size={13} />
                      )}
                      Submit review
                    </button>
                  </div>
                  <textarea
                    value={reviewBody}
                    onChange={(e: any) => setReviewBody(e.target.value)}
                    rows={3}
                    placeholder="Review notes (required for comments, optional otherwise)…"
                    className="w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 focus:outline-none focus:border-gray-600"
                  />
                </div>
              )}
            </>
          )}

          <SectionHeader>Activity</SectionHeader>
          <p className="text-xs text-gray-500 mb-3">
            Chronological history{isNative ? '' : ' from GitHub'} (open/merge/close, reviews, and
            comments).
          </p>
          <PrActivityTimeline pr={pr} detail={detail} />

          {isOpen && (
            <div className="mt-6 border border-gh-border rounded-xl p-4 bg-gh-subtle">
              <p className="text-sm font-semibold text-gh-fg mb-2">
                {mergeState.enabled ? 'Ready to merge' : mergeState.reason || 'Merge pull request'}
              </p>
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={onMerge}
                  disabled={mergeDisabled}
                  title={mergeTitle}
                  className="gh-btn-primary gh-btn"
                >
                  {merging ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <GitMerge size={14} />
                  )}
                  Merge pull request
                </button>
                {isOpen && (
                  <button
                    type="button"
                    onClick={handleClose}
                    disabled={closing || !pr.html_url}
                    className="gh-btn"
                  >
                    Close pull request
                  </button>
                )}
              </div>
            </div>
          )}
        </>
      )}

      {prTab === 'commits' && (
        <div
          className="border border-gh-border rounded-xl overflow-hidden"
          data-testid="pr-commits-tab"
        >
          {(detail.commits || []).map((c: any) => (
            <div
              key={c.sha || c.subject}
              className="flex items-center gap-3 px-3 py-2 border-b border-gh-borderMuted last:border-b-0"
            >
              <GitCommit size={14} className="text-gh-muted" />
              <span className="text-sm text-gh-fg truncate flex-1">{c.subject}</span>
              {c.author ? <span className="text-xs text-gh-muted">{c.author}</span> : null}
              <code className="text-[12px] font-mono text-gh-muted">
                {String(c.sha || '').slice(0, 8)}
              </code>
            </div>
          ))}
          {(!detail.commits || detail.commits.length === 0) && (
            <p className="text-sm text-gh-muted px-3 py-4">
              No commits listed for this pull request.
            </p>
          )}
        </div>
      )}

      {prTab === 'checks' && (
        <>
          {/* CI Checks */}
          <div className="flex items-center gap-3">
            <SectionHeader>CI Checks</SectionHeader>
            {ciRerunnable && (
              <button
                type="button"
                onClick={() => handleRerunChecks()}
                title="Re-run all checks against this commit"
                data-testid="pr-rerun-checks"
                className="mt-6 flex items-center gap-1.5 text-xs text-gray-400 hover:text-gray-200 transition-colors"
              >
                <RefreshCw size={12} />
                Re-run all checks
              </button>
            )}
          </div>
          {displayRun && (
            <div className="space-y-1.5" data-testid="pr-ci-run-row">
              <RunRow
                projectId={projectId}
                run={displayRun}
                onRerun={isRerunTarget && ciRerunnable ? () => handleRerunChecks() : null}
                onStop={isRerunTarget ? handleStopCiRun : null}
              />
            </div>
          )}
          {!displayRun && (!detail.checks || detail.checks.length === 0) && (
            <p className="text-sm text-gray-500" data-testid="pr-checks-empty-note">
              {detail.checks_note || 'No checks reported.'}
            </p>
          )}
          {!displayRun && Array.isArray(detail.checks) && detail.checks.length > 0 && (
            <div className="bg-gray-900/40 border border-gray-800 rounded-lg overflow-hidden">
              {detail.checks.map((chk: any, i: any) => (
                <CheckRow
                  key={chk.id || chk.name || i}
                  chk={chk}
                  onRerunJob={ciRerunnable ? (jobId: any) => handleRerunChecks(jobId) : null}
                />
              ))}
            </div>
          )}

          {/* Commits now render inline in the Activity timeline above. */}
        </>
      )}

      {prTab === 'files' && (
        <>
          {/* Files changed — last on the page: diffs can be very long and each
            file section starts collapsed so review/activity/checks stay in
            view without scrolling past a wall of patch text. */}
          <SectionHeader>Files changed</SectionHeader>
          <PrFilesChanged
            prUrl={pr.html_url}
            inlineComments={isNative ? (detail.inline_comments ?? []) : []}
            onAddComment={
              editable
                ? async ({ filePath, line, side, body }: any) => {
                    try {
                      await api.addNativePrComment(projectId, pr.number, {
                        filePath,
                        line,
                        side,
                        body,
                      });
                      onRefresh();
                    } catch (err: any) {
                      toastErr(err);
                    }
                  }
                : null
            }
            onDeleteComment={
              editable
                ? async (comment: any) => {
                    try {
                      await api.deleteNativePrComment(projectId, pr.number, comment.id);
                      onRefresh();
                    } catch (err: any) {
                      toastErr(err);
                    }
                  }
                : null
            }
            onSetResolved={
              // Not gated on `editable`: tidying up a finished review is still
              // useful once the PR is closed or merged.
              isNative
                ? async ({ filePath, line, side, resolved }: any) => {
                    try {
                      await api.setNativePrCommentThreadResolved(projectId, pr.number, {
                        filePath,
                        line,
                        side,
                        resolved,
                      });
                      onRefresh();
                    } catch (err: any) {
                      toastErr(err);
                    }
                  }
                : null
            }
          />
        </>
      )}

      <div className="h-10" />
    </div>
  );
}

/** Default PR title from a branch name: last segment, separators → spaces. */
function titleFromBranch(branch: any) {
  const last = (
    String(branch || '')
      .split('/')
      .pop() ?? ''
  )
    .replace(/[-_]+/g, ' ')
    .trim();
  return last ? last.charAt(0).toUpperCase() + last.slice(1) : branch;
}

function isAgentHubManagedSessionBranch(branch: any) {
  return /^agent-hub\/[^/]+\/session-[^/]+$/.test(String(branch || ''));
}

function prHeadBranch(pr: any) {
  return typeof pr?.head === 'string' ? pr.head : null;
}

const BRANCH_CHANGE_SCAN_CONCURRENCY = 4;

export async function mapWithConcurrency(items: any, limit: any, mapper: any) {
  const capped = Math.max(1, Math.min(limit, items.length));
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: capped }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await mapper(items[index], index);
      }
    }),
  );
  return results;
}

function BranchChangesPreview({ projectId, branch, enabled = true }: any) {
  const [state, setState] = useState<any>({ loading: false, data: null, error: null });

  useEffect(() => {
    let alive = true;
    if (!enabled || !projectId || !branch) {
      setState({ loading: false, data: null, error: null });
      return () => {
        alive = false;
      };
    }
    setState({ loading: true, data: null, error: null });
    api
      .getNativePrBranchChanges(projectId, branch)
      .then((data: any) => {
        if (alive) setState({ loading: false, data, error: null });
      })
      .catch((err: any) => {
        if (alive) {
          setState({
            loading: false,
            data: null,
            error: String(err?.message || err || 'Failed to load file changes'),
          });
        }
      });
    return () => {
      alive = false;
    };
  }, [projectId, branch, enabled]);

  if (!enabled || !branch) return null;

  const stats = state.data?.stats;
  const files = Array.isArray(state.data?.files) ? state.data.files : [];

  return (
    <div
      className="border border-gray-800 bg-gray-950/70 rounded-lg overflow-hidden"
      data-testid={`branch-changes-${branch}`}
    >
      <div className="px-3 py-2 border-b border-gray-800 flex items-center gap-2">
        <span className="text-xs font-semibold text-gray-300">File changes</span>
        <span className="flex-1" />
        {state.loading && <Loader2 size={13} className="animate-spin text-gray-500" />}
        {stats && (
          <span className="text-xs text-gray-500">
            {stats.changedFiles} file{stats.changedFiles === 1 ? '' : 's'}
            <span className="text-emerald-400 ml-2">+{stats.additions}</span>
            <span className="text-red-400 ml-1">-{stats.deletions}</span>
          </span>
        )}
      </div>
      {state.error ? (
        <div className="px-3 py-2 text-xs text-amber-300">{state.error}</div>
      ) : state.loading ? (
        <div className="px-3 py-2 text-xs text-gray-500">Loading file changes...</div>
      ) : files.length === 0 ? (
        <div className="px-3 py-2 text-xs text-gray-500">No file changes against base.</div>
      ) : (
        <div className="max-h-48 overflow-y-auto divide-y divide-gray-900">
          {files.map((file: any) => (
            <div key={file.filename} className="px-3 py-2 flex items-center gap-3 text-xs">
              <span className="w-16 shrink-0 uppercase text-[10px] text-gray-500">
                {file.status}
              </span>
              <span
                className="min-w-0 flex-1 truncate font-mono text-gray-300"
                title={file.filename}
              >
                {file.filename}
              </span>
              <span className="shrink-0 text-emerald-400">+{file.additions}</span>
              <span className="shrink-0 text-red-400">-{file.deletions}</span>
            </div>
          ))}
          {state.data?.truncated && (
            <div className="px-3 py-2 text-xs text-gray-500">Showing first 100 files.</div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * GitHub-style "Compare & pull request" banner for a recently pushed
 * branch with no open PR. Expands into an inline create form.
 */
function RecentPushBanner({ push, onCreate, projectId }: any) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(() => titleFromBranch(push.branch));
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<any>(null);

  const submit = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onCreate(push.branch, { title: title.trim(), body });
    } catch (err: any) {
      setError(String(err?.message || err || 'Failed to create PR'));
    } finally {
      setBusy(false);
    }
  };

  // Optional AI assist — fills the fields, which stay fully editable.
  const generate = async () => {
    if (generating) return;
    setGenerating(true);
    setError(null);
    try {
      const r = await api.generatePrDescription(projectId, push.branch);
      if (r?.title) setTitle(r.title);
      if (typeof r?.body === 'string') setBody(r.body);
    } catch (err: any) {
      setError(String(err?.message || err || 'Generation failed'));
    } finally {
      setGenerating(false);
    }
  };

  return (
    <div
      className="bg-amber-950/20 border border-amber-700/40 rounded-lg p-3 mb-2"
      data-testid={`recent-push-${push.branch}`}
    >
      <div className="flex items-center gap-2 flex-wrap">
        <GitPullRequest size={14} className="text-amber-400 flex-shrink-0" />
        <code className="text-xs text-amber-200 bg-gray-900/60 px-1.5 py-0.5 rounded">
          {push.branch}
        </code>
        <span className="text-xs text-amber-200/80">
          had a recent push {relativePrTime(new Date(push.pushedAt).toISOString())}
        </span>
        <span className="flex-1" />
        <button
          type="button"
          onClick={() => setOpen(!open)}
          data-testid={`recent-push-create-${push.branch}`}
          className="text-xs bg-emerald-600 hover:bg-emerald-500 text-white px-3 py-1.5 rounded-lg transition-colors"
        >
          {open ? 'Cancel' : 'Create pull request'}
        </button>
      </div>
      {open && (
        <div className="mt-3 space-y-2" data-testid={`recent-push-form-${push.branch}`}>
          <input
            value={title}
            onChange={(e: any) => setTitle(e.target.value)}
            placeholder="PR title"
            className="w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-gray-600"
          />
          <textarea
            value={body}
            onChange={(e: any) => setBody(e.target.value)}
            rows={10}
            placeholder={'## Summary\n…\n\n## Test plan\n…'}
            className="w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 font-mono focus:outline-none focus:border-gray-600"
          />
          <BranchChangesPreview projectId={projectId} branch={push.branch} enabled={open} />
          {error && <p className="text-xs text-red-400">{error}</p>}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={submit}
              disabled={busy || !title.trim()}
              data-testid={`recent-push-submit-${push.branch}`}
              className="flex items-center gap-1.5 text-sm bg-emerald-600 hover:bg-emerald-500 disabled:bg-gray-700 disabled:text-gray-500 text-white px-3 py-1.5 rounded-lg transition-colors"
            >
              {busy ? <Loader2 size={13} className="animate-spin" /> : <GitPullRequest size={13} />}
              Create pull request
            </button>
            <button
              type="button"
              onClick={generate}
              disabled={generating || busy}
              title="Generate a title and description from the branch diff (you can still edit them)"
              data-testid={`recent-push-generate-${push.branch}`}
              className="flex items-center gap-1.5 text-sm text-purple-300 hover:text-purple-100 border border-purple-700/40 bg-purple-950/20 hover:bg-purple-950/40 px-3 py-1.5 rounded-lg transition-colors disabled:opacity-50"
            >
              {generating ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
              {generating ? 'Generating…' : 'Generate with AI'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * GitHub-style "New pull request" for any existing branch: pick a head
 * branch, optionally AI-generate the text, create. Base is the default
 * branch (matching the create endpoint's default).
 */
function NewPrPanel({ projectId, onCreate, onClose, excludedBranches = new Set() }: any) {
  const [branchData, setBranchData] = useState<any>(null);
  const [branch, setBranch] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<any>(null);
  const [candidateChanges, setCandidateChanges] = useState<Record<string, any>>({});

  useEffect(() => {
    let alive = true;
    api
      .getGitHostBranches(projectId)
      .then((d: any) => alive && setBranchData(d))
      .catch(() => alive && setBranchData({ defaultBranch: null, branches: [] }));
    return () => {
      alive = false;
    };
  }, [projectId]);

  const branchesLoaded = branchData !== null;
  const defaultBranch = branchData?.defaultBranch || 'main';
  const rawCandidates = useMemo(
    () =>
      (branchData?.branches || [])
        .map((b: any) => b.name)
        .filter(
          (name: any) =>
            name !== defaultBranch &&
            !isAgentHubManagedSessionBranch(name) &&
            !excludedBranches.has(name),
        ),
    [branchData, defaultBranch, excludedBranches],
  );
  // Stable content key for the candidate set. The branch-scan effect below keys off
  // this string, not the `rawCandidates` array identity — otherwise any parent
  // re-render (soft refresh, WS event) that hands down a fresh `excludedBranches`
  // Set would churn `rawCandidates` and re-trigger the whole scan, resetting every
  // entry to `{loading:true}` and re-hammering the server (AH-1251).
  const rawCandidatesKey = useMemo(() => rawCandidates.join('\n'), [rawCandidates]);
  const rawCandidatesRef = useRef<any[]>(rawCandidates);
  rawCandidatesRef.current = rawCandidates;
  const candidates = rawCandidates.filter((name: any) => candidateChanges[name]?.hasChanges);
  const candidateScanDone =
    branchData !== null &&
    rawCandidates.every((name: any) => {
      const result = candidateChanges[name];
      return result && ('hasChanges' in result || result.scanError);
    });
  const candidateScanFailed =
    branchData !== null && rawCandidates.some((name: any) => candidateChanges[name]?.scanError);

  useEffect(() => {
    let alive = true;
    if (branchData === null) return () => {};
    const names = rawCandidatesRef.current;
    if (names.length === 0) {
      setCandidateChanges({});
      return () => {
        alive = false;
      };
    }
    setCandidateChanges(Object.fromEntries(names.map((name: any) => [name, { loading: true }])));
    mapWithConcurrency(names, BRANCH_CHANGE_SCAN_CONCURRENCY, async (name: any) => {
      try {
        const changes = await api.getNativePrBranchChanges(projectId, name);
        return [name, { hasChanges: Number(changes?.stats?.changedFiles || 0) > 0 }];
      } catch {
        return [name, { hasChanges: true, scanError: true }];
      }
    }).then((entries: any) => {
      if (alive) setCandidateChanges(Object.fromEntries(entries));
    });
    return () => {
      alive = false;
    };
    // Keyed on the candidate content (rawCandidatesKey), not the array identity,
    // so the scan only re-runs when the actual branch set changes, not on every
    // reference-churning parent re-render (AH-1251). Candidate names are read from
    // rawCandidatesRef so the effect body never closes over a stale array.
  }, [projectId, branchData, rawCandidatesKey]);

  useEffect(() => {
    if (branch && candidateChanges[branch]?.hasChanges === false) {
      setBranch('');
    }
  }, [branch, candidateChanges]);

  const pick = (name: any) => {
    setBranch(name);
    if (!title.trim()) setTitle(titleFromBranch(name));
  };

  const submit = async () => {
    if (!branch || !title.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onCreate(branch, { title: title.trim(), body });
      onClose();
    } catch (err: any) {
      setError(String(err?.message || err || 'Failed to create PR'));
    } finally {
      setBusy(false);
    }
  };

  const generate = async () => {
    if (!branch || generating) return;
    setGenerating(true);
    setError(null);
    try {
      const r = await api.generatePrDescription(projectId, branch);
      if (r?.title) setTitle(r.title);
      if (typeof r?.body === 'string') setBody(r.body);
    } catch (err: any) {
      setError(String(err?.message || err || 'Generation failed'));
    } finally {
      setGenerating(false);
    }
  };

  return (
    <div
      className="bg-gray-900 border border-gray-700 rounded-lg p-4 mb-4 space-y-2"
      data-testid="new-pr-panel"
    >
      <div className="flex items-center gap-2">
        <GitPullRequest size={15} className="text-gray-400" />
        <span className="text-sm font-medium text-white">New pull request</span>
        <span className="flex-1" />
        <button
          type="button"
          onClick={onClose}
          className="text-gray-500 hover:text-gray-300 transition-colors"
          aria-label="Close new pull request panel"
        >
          <X size={14} />
        </button>
      </div>
      <div className="flex items-center gap-2 text-sm">
        <select
          value={branch}
          onChange={(e: any) => pick(e.target.value)}
          data-testid="new-pr-branch"
          className="bg-gray-950 border border-gray-700 rounded-lg px-2 py-1.5 text-sm text-gray-200 focus:outline-none focus:border-gray-600 max-w-[50%]"
        >
          <option value="">
            {branchData === null || !candidateScanDone ? 'Loading branches…' : 'Select a branch…'}
          </option>
          {candidates.map((name: any) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
        <span className="text-gray-500">→</span>
        <code
          className="text-xs bg-gray-800/60 px-1.5 py-0.5 rounded text-gray-300"
          data-testid="new-pr-base-branch"
        >
          {branchesLoaded ? defaultBranch : '…'}
        </code>
      </div>
      {branchData !== null && candidateScanDone && candidates.length === 0 && (
        <p className="text-xs text-gray-500">
          No branches with file changes against {defaultBranch}.
        </p>
      )}
      {candidateScanDone && candidateScanFailed && (
        <p className="text-xs text-amber-300">
          Some branches could not be prechecked, so they remain selectable.
        </p>
      )}
      <input
        value={title}
        onChange={(e: any) => setTitle(e.target.value)}
        placeholder="PR title"
        className="w-full bg-gray-950 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-gray-600"
      />
      <textarea
        value={body}
        onChange={(e: any) => setBody(e.target.value)}
        rows={10}
        placeholder={'## Summary\n…\n\n## Test plan\n…'}
        className="w-full bg-gray-950 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 font-mono focus:outline-none focus:border-gray-600"
      />
      <BranchChangesPreview projectId={projectId} branch={branch} enabled={!!branch} />
      {error && <p className="text-xs text-red-400">{error}</p>}
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={submit}
          disabled={busy || !branch || !title.trim()}
          data-testid="new-pr-submit"
          className="flex items-center gap-1.5 text-sm bg-emerald-600 hover:bg-emerald-500 disabled:bg-gray-700 disabled:text-gray-500 text-white px-3 py-1.5 rounded-lg transition-colors"
        >
          {busy ? <Loader2 size={13} className="animate-spin" /> : <GitPullRequest size={13} />}
          Create pull request
        </button>
        <button
          type="button"
          onClick={generate}
          disabled={generating || busy || !branch}
          title="Generate a title and description from the branch diff (you can still edit them)"
          data-testid="new-pr-generate"
          className="flex items-center gap-1.5 text-sm text-purple-300 hover:text-purple-100 border border-purple-700/40 bg-purple-950/20 hover:bg-purple-950/40 px-3 py-1.5 rounded-lg transition-colors disabled:opacity-50"
        >
          {generating ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
          {generating ? 'Generating…' : 'Generate with AI'}
        </button>
      </div>
    </div>
  );
}

// Main page

/**
 * Remount per project, for the same reason RepositoryPage does: 22 of this
 * component's 23 state variables were surviving a project switch, and only
 * `page` was being reset. The worst of them is `sessionSpawnedByPr`, keyed by
 * PR NUMBER — so project B's PR #123 inherited project A's "session started"
 * marker. Keying here makes the isolation structural instead of a reset list
 * nobody can keep complete.
 */
export default function PullRequestsPage(props: any) {
  return <PullRequestsPageInner key={props?.projectId} {...props} />;
}

function PullRequestsPageInner({
  projectId,
  project,
  onOpenSession,
  onToast,
  /** Navigate to the kanban board (linked-card chip). */
  onOpenCard = null,
  /** Navigate to an epic page (linked-epic chip). */
  onOpenEpic = null,
  /** Bumped from App when GitHub/kanban activity should re-sync the open PR list. */
  listRefreshNonce = 0,
  /** Bumped when only the open PR has news, such as check progress. */
  detailRefreshNonce = 0,
  /** When set, opens this PR's detail view (deep link / browser history). */
  initialPrNumber = null,
  /** Reports the open PR number (null when back on the list) so the URL stays shareable. */
  onPrNumberChange = null,
  /** Navigate to the GitHub-style Code tab (repository page). */
  onOpenRepo = null,
  /** Navigate to the Repository view's Deployments tab. */
  onOpenDeployments = null,
}: any) {
  const [state, setState] = useState('open');
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [pulls, setPulls] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<any>(null);
  const [refreshing, setRefreshing] = useState(false);

  const [selectedNumber, setSelectedNumber] = useState<any>(null);
  const [detail, setDetail] = useState<any>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<any>(null);
  const [resolving, setResolving] = useState(false);
  const [resolvingFromList, setResolvingFromList] = useState<any>(null);
  const [mergingDetail, setMergingDetail] = useState(false);
  const [mergingFromList, setMergingFromList] = useState<any>(null);
  const [bulkResolving, setBulkResolving] = useState(false);
  /** PR numbers for which a resolve run spawned a session (inline checkmark; no auto navigation). */
  const [sessionSpawnedByPr, setSessionSpawnedByPr] = useState<Record<string, any>>(() => ({}));
  const [openPrCount, setOpenPrCount] = useState<any>(null);
  const [closedPrCount, setClosedPrCount] = useState<any>(null);
  const [searchQuery, setSearchQuery] = useState('is:pr is:open');
  /** True when the search set was capped at SEARCH_MAX_PAGES. */
  const [searchTruncated, setSearchTruncated] = useState(false);

  const parsedQuery = useMemo(() => parsePrSearchQuery(searchQuery), [searchQuery]);
  const searchTerms = parsedQuery.terms;
  const mergedFilter = parsedQuery.merged;
  // Any constraint the server cannot express has to be applied to rows we
  // filter ourselves, which is only correct over the WHOLE result set — so
  // `is:merged` alone must trigger the full fetch just like free text does.
  const searching = Boolean(searchTerms) || mergedFilter !== null;
  // Qualifiers in the box win over the tab, so `is:closed` typed on the Open
  // tab actually requests closed PRs instead of being stripped and ignored.
  const requestedState = parsedQuery.state ?? state;

  const resolveAgentId =
    Array.isArray(project?.agents) && project.agents.length > 0
      ? typeof project.agents[0] === 'string'
        ? project.agents[0]
        : project.agents[0]?.id
      : null;

  /** Latest `onPrNumberChange`, so callers don't have to memoize it for our handlers to stay stable. */
  const notifyPrNumberRef = useRef<any>(null);
  notifyPrNumberRef.current = typeof onPrNumberChange === 'function' ? onPrNumberChange : null;

  /** Monotonic counter so an older in-flight list fetch cannot clobber newer results (Strict Mode / rapid tab switches). */
  const listFetchGenRef = useRef(0);
  const detailFetchGenRef = useRef(0);

  const loadList = useCallback(
    async ({ soft = false }: any = {}) => {
      if (!projectId) {
        setError('No project selected.');
        setLoading(false);
        setRefreshing(false);
        return;
      }
      const gen = ++listFetchGenRef.current;
      setError(null);
      if (soft) setRefreshing(true);
      else setLoading(true);
      try {
        if (searching) {
          // Whole-result-set fetch: client-side text matching over a single
          // page would drop PRs that exist further down the list.
          const all: any[] = [];
          let more = false;
          for (let p = 1; p <= SEARCH_MAX_PAGES; p += 1) {
            const data = await api.getProjectPulls(projectId, {
              state: requestedState,
              limit: SEARCH_PAGE_SIZE,
              page: p,
            });
            if (gen !== listFetchGenRef.current) return;
            all.push(...(data.pulls || []));
            more = Boolean(data.hasMore);
            if (!more) break;
          }
          setPulls(all);
          setHasMore(false);
          setSearchTruncated(more);
          return;
        }
        setSearchTruncated(false);
        const data = await api.getProjectPulls(projectId, {
          state: requestedState,
          limit: PAGE_SIZE,
          page,
        });
        if (gen !== listFetchGenRef.current) return;
        setPulls(data.pulls || []);
        setHasMore(Boolean(data.hasMore));
        const n = Array.isArray(data.pulls) ? data.pulls.length : 0;
        if (requestedState === 'open' && page === 1) setOpenPrCount(data.hasMore ? `${n}+` : n);
        if (requestedState === 'closed' && page === 1) setClosedPrCount(data.hasMore ? `${n}+` : n);
      } catch (err: any) {
        if (gen !== listFetchGenRef.current) return;
        console.warn('Failed to load PRs:', err?.message || err);
        setError(err?.message || 'Failed to load PRs');
        setPulls([]);
        // `hasMore` is left alone: a dropped request says nothing about
        // whether a next page exists, and clearing it would strip the pager
        // (see the pager's render condition) right when the user needs it to
        // step back off a page that will not load.
      } finally {
        if (gen === listFetchGenRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [projectId, requestedState, page, searching],
  );

  // Editing the query changes which rows exist, so page 2 of the old result
  // set is meaningless. Resetting here (not just in the tab handler) covers
  // qualifiers typed directly into the box.
  useEffect(() => {
    setPage(1);
  }, [requestedState, searchTerms, mergedFilter]);

  const loadListRef = useRef(loadList);
  loadListRef.current = loadList;

  // Recently pushed branches without an open PR — the GitHub-style
  // "Compare & pull request" banner (Hub-hosted projects only).
  const isHostedProject = project?.gitHost === 'agenthub';
  const [showNewPr, setShowNewPr] = useState(false);
  const [recentPushes, setRecentPushes] = useState<any[]>([]);
  const loadRecentPushes = useCallback(async () => {
    if (!projectId || !isHostedProject) return;
    try {
      const data = await api.getGitHostRecentPushes(projectId);
      setRecentPushes(data.pushes || []);
    } catch {
      setRecentPushes([]);
    }
  }, [projectId, isHostedProject]);

  const handleCreatePrFromBranch = useCallback(
    async (branch: any, { title, body }: any) => {
      const res = await api.createNativePr(projectId, {
        headBranch: branch,
        title,
        body,
      });
      if (typeof onToast === 'function') {
        onToast(
          res.created
            ? `PR #${res.number} opened for ${branch}.`
            : `PR #${res.number} already open.`,
          'success',
          5000,
        );
      }
      loadRecentPushes();
      loadListRef.current({ soft: true });
      setSelectedNumber(res.number);
      setDetail(null);
      loadDetailRef.current?.(res.number);
      notifyPrNumberRef.current?.(res.number);
      return res;
    },
    [projectId, onToast, loadRecentPushes],
  );
  const loadDetailRef = useRef<any>(null);

  useEffect(() => {
    loadList({ soft: false });
    loadRecentPushes();
  }, [loadList, loadRecentPushes]);

  const selectedNumberRef = useRef<any>(null);
  useEffect(() => {
    if (!listRefreshNonce) return;
    loadListRef.current({ soft: true });
    loadRecentPushes();
    // Keep an open detail view live too — CI job/PR events bump this nonce.
    if (selectedNumberRef.current) loadDetailRef.current?.(selectedNumberRef.current);
  }, [listRefreshNonce, loadRecentPushes]);

  useEffect(() => {
    if (!detailRefreshNonce) return;
    if (selectedNumberRef.current) loadDetailRef.current?.(selectedNumberRef.current);
  }, [detailRefreshNonce]);

  const loadDetail = useCallback(
    async (number: any) => {
      if (!projectId || !number) return;
      const gen = ++detailFetchGenRef.current;
      setDetailLoading(true);
      setDetailError(null);
      try {
        const data = await api.getProjectPullDetail(projectId, number);
        if (gen !== detailFetchGenRef.current) return;
        setDetail(data);
      } catch (err: any) {
        if (gen !== detailFetchGenRef.current) return;
        console.warn('Failed to load PR detail:', err?.message || err);
        setDetailError(err?.message || 'Failed to load PR');
        setDetail(null);
      } finally {
        if (gen === detailFetchGenRef.current) {
          setDetailLoading(false);
        }
      }
    },
    [projectId],
  );

  // The open PR number is owned by the URL: a deep link, a browser Back out of
  // a detail view, and a row click all arrive here. Selecting a row updates the
  // URL first (`onPrNumberChange`), so the guard below keeps that round trip
  // from re-fetching a detail the click already loaded.
  useEffect(() => {
    if (!projectId) return;
    const n = Number.parseInt(String(initialPrNumber ?? ''), 10);
    if (!Number.isFinite(n) || n < 1) {
      if (selectedNumberRef.current != null) {
        setSelectedNumber(null);
        setDetail(null);
        setDetailError(null);
      }
      return;
    }
    if (selectedNumberRef.current === n) return;
    setSelectedNumber(n);
    setDetail(null);
    loadDetail(n);
  }, [initialPrNumber, projectId, loadDetail]);

  loadDetailRef.current = loadDetail;
  selectedNumberRef.current = selectedNumber;

  // Poll while checks are running so job states tick over even if a WS
  // event is missed (mirrors the Runners page's live polling).
  const hasLiveChecks =
    Array.isArray(detail?.checks) &&
    detail.checks.some((c: any) => c.status === 'queued' || c.status === 'in_progress');
  useEffect(() => {
    if (!hasLiveChecks || !selectedNumber) return undefined;
    const t = setInterval(() => loadDetailRef.current?.(selectedNumber), 8000);
    return () => clearInterval(t);
  }, [hasLiveChecks, selectedNumber]);

  const handleSelect = (pr: any) => {
    setSelectedNumber(pr.number);
    setDetail(null);
    loadDetail(pr.number);
    notifyPrNumberRef.current?.(pr.number);
  };

  const handleBack = () => {
    setSelectedNumber(null);
    setDetail(null);
    setDetailError(null);
    notifyPrNumberRef.current?.(null);
  };

  const handleRefresh = () => {
    setRefreshing(true);
    if (selectedNumber) {
      loadDetail(selectedNumber).finally(() => setRefreshing(false));
    } else {
      loadList({ soft: true });
    }
  };

  const applyResolveOutcome = useCallback(
    (res: any, prLabel: any, prNumber: any, { legacyDetailCleanCopy = false }: any = {}) => {
      if (res?.sessionId) {
        if (prNumber != null) {
          setSessionSpawnedByPr((prev: any) => ({ ...prev, [prNumber]: res.sessionId }));
        }
        if (typeof onToast === 'function') {
          const kinds = Array.isArray(res.triggered) ? res.triggered.join(', ') : '';
          onToast(
            kinds
              ? `Resolving ${prLabel} — ${kinds}`
              : `Resolving ${prLabel} — agent session started`,
            'success',
            5000,
          );
        }
      } else if (typeof onToast === 'function') {
        onToast(
          legacyDetailCleanCopy
            ? 'Nothing to resolve — PR looks clean.'
            : `Nothing to resolve — ${prLabel} looks clean.`,
          'info',
          5000,
        );
      }
    },
    [onToast],
  );

  const handleResolve = useCallback(async () => {
    if (!projectId || !selectedNumber || !resolveAgentId || resolving) return;
    const prLabel = `PR #${selectedNumber}`;
    setResolving(true);
    try {
      const res = await api.resolvePR(projectId, selectedNumber, {
        agentId: resolveAgentId,
      });
      applyResolveOutcome(res, prLabel, selectedNumber, { legacyDetailCleanCopy: true });
    } catch (err: any) {
      const msg = err?.message || 'Failed to resolve PR';
      if (typeof onToast === 'function') {
        onToast(`Resolve PR failed: ${msg}`, 'error', 6000);
      } else {
        console.warn('Resolve PR failed:', msg);
      }
    } finally {
      setResolving(false);
    }
  }, [projectId, selectedNumber, resolveAgentId, resolving, applyResolveOutcome, onToast]);

  const handleMerge = useCallback(async () => {
    if (!projectId || !selectedNumber || mergingDetail) return;
    const pr = detail?.pr;
    if (!pr?.html_url) {
      if (typeof onToast === 'function') {
        onToast('Cannot merge: this PR has no URL.', 'error', 5000);
      }
      return;
    }
    if (!mergeButtonState(pr).enabled) return;
    const prLabel = `PR #${selectedNumber}`;
    setMergingDetail(true);
    try {
      const res = await api.mergePr(pr.html_url, 'squash');
      if (typeof onToast === 'function') {
        onToast(
          res?.alreadyMerged ? `${prLabel} was already merged.` : `${prLabel} merged.`,
          'success',
          5000,
        );
      }
      // Refresh detail + list so badges/state reflect the merge.
      loadDetail(selectedNumber);
      loadListRef.current({ soft: true });
    } catch (err: any) {
      const msg = err?.message || 'Failed to merge PR';
      if (typeof onToast === 'function') {
        onToast(`Merge failed (${prLabel}): ${msg.replace(/^(\d{3}):\s*/, '')}`, 'error', 7000);
      } else {
        console.warn('Merge failed:', msg);
      }
    } finally {
      setMergingDetail(false);
    }
  }, [projectId, selectedNumber, mergingDetail, detail, onToast, loadDetail]);

  const handleMergeFromList = useCallback(
    async (prNumber: any) => {
      if (!projectId || bulkResolving || mergingFromList != null) return;
      const pr = pulls.find((p: any) => p.number === prNumber);
      if (!pr?.html_url) {
        if (typeof onToast === 'function') {
          onToast(`Cannot merge PR #${prNumber}: it has no URL.`, 'error', 5000);
        }
        return;
      }
      if (!mergeButtonState(pr).enabled) return;
      const prLabel = `PR #${prNumber}`;
      setMergingFromList(prNumber);
      try {
        const res = await api.mergePr(pr.html_url, 'squash');
        if (typeof onToast === 'function') {
          onToast(
            res?.alreadyMerged ? `${prLabel} was already merged.` : `${prLabel} merged.`,
            'success',
            5000,
          );
        }
        loadListRef.current({ soft: true });
      } catch (err: any) {
        const msg = err?.message || 'Failed to merge PR';
        if (typeof onToast === 'function') {
          onToast(`Merge failed (${prLabel}): ${msg.replace(/^(\d{3}):\s*/, '')}`, 'error', 7000);
        } else {
          console.warn('Merge failed:', msg);
        }
      } finally {
        setMergingFromList(null);
      }
    },
    [projectId, pulls, bulkResolving, mergingFromList, onToast],
  );

  const handleResolveFromList = useCallback(
    async (prNumber: any) => {
      if (!projectId || !resolveAgentId || bulkResolving || resolvingFromList != null) return;
      const prLabel = `PR #${prNumber}`;
      setResolvingFromList(prNumber);
      try {
        const res = await api.resolvePR(projectId, prNumber, { agentId: resolveAgentId });
        applyResolveOutcome(res, prLabel, prNumber);
      } catch (err: any) {
        const msg = err?.message || 'Failed to resolve PR';
        if (typeof onToast === 'function') {
          onToast(`Resolve PR failed (${prLabel}): ${msg}`, 'error', 6000);
        } else {
          console.warn('Resolve PR failed:', msg);
        }
      } finally {
        setResolvingFromList(null);
      }
    },
    [projectId, resolveAgentId, bulkResolving, resolvingFromList, applyResolveOutcome, onToast],
  );

  /** How the result-count line names the active constraints. */
  const searchSummaryLabel = searchTerms
    ? `"${searchTerms}"`
    : mergedFilter === true
      ? 'merged pull requests'
      : mergedFilter === false
        ? 'unmerged pull requests'
        : 'this search';

  /** Rows actually on screen — every query constraint is part of the result set. */
  const visiblePulls = useMemo(
    () =>
      searching
        ? pulls.filter(
            (pr: any) => prMatchesMerged(pr, mergedFilter) && prMatchesTerms(pr, searchTerms),
          )
        : pulls,
    [pulls, searching, mergedFilter, searchTerms],
  );

  const handleResolveAll = useCallback(async () => {
    if (
      !projectId ||
      !resolveAgentId ||
      visiblePulls.length === 0 ||
      bulkResolving ||
      resolvingFromList != null
    ) {
      return;
    }
    setBulkResolving(true);
    let spawned = 0;
    let clean = 0;
    let failed = 0;
    try {
      // visiblePulls, not pulls: a filtered list must not dispatch agent
      // sessions for rows the user cannot see.
      for (const pr of visiblePulls) {
        try {
          const res = await api.resolvePR(projectId, pr.number, { agentId: resolveAgentId });
          if (res?.sessionId) {
            spawned += 1;
            setSessionSpawnedByPr((prev: any) => ({ ...prev, [pr.number]: res.sessionId }));
            const kinds = Array.isArray(res.triggered) ? res.triggered.join(', ') : '';
            if (typeof onToast === 'function') {
              onToast(
                kinds
                  ? `PR #${pr.number}: session started (${kinds})`
                  : `PR #${pr.number}: agent session started`,
                'success',
                4000,
              );
            }
          } else {
            clean += 1;
          }
        } catch (err: any) {
          failed += 1;
          const msg = err?.message || 'error';
          if (typeof onToast === 'function') {
            onToast(`PR #${pr.number}: resolve failed — ${msg}`, 'error', 5500);
          }
        }
      }
      if (typeof onToast === 'function') {
        const parts = [
          `${spawned} session(s) started`,
          `${clean} already clean`,
          failed ? `${failed} failed` : null,
        ].filter(Boolean);
        onToast(
          `Resolve all finished: ${parts.join(', ')}.`,
          spawned > 0 ? 'success' : 'info',
          8000,
        );
      }
    } finally {
      setBulkResolving(false);
    }
  }, [projectId, resolveAgentId, visiblePulls, bulkResolving, resolvingFromList, onToast]);

  // Memoized on the head-branch *content* (not the `pulls` array identity, which
  // gets a fresh reference on every soft refresh / WS-driven reload). A stable Set
  // reference keeps NewPrPanel's branch-scan effect from re-firing on every parent
  // render. See AH-1251 (the picker hammered the server and never left "Loading
  // branches…").
  const openPrHeadBranchKey = (pulls || []).map(prHeadBranch).filter(Boolean).sort().join('\n');
  const openPrHeadBranches = useMemo(
    () => new Set(openPrHeadBranchKey ? openPrHeadBranchKey.split('\n') : []),
    [openPrHeadBranchKey],
  );
  const visibleRecentPushes = (recentPushes || []).filter(
    (push: any) =>
      push?.branch &&
      !isAgentHubManagedSessionBranch(push.branch) &&
      !openPrHeadBranches.has(push.branch),
  );

  const wrapChrome = (children: any) => (
    <GitHubRepoChrome
      project={project}
      projectId={projectId}
      active="pulls"
      openPrCount={openPrCount}
      onOpenCode={typeof onOpenRepo === 'function' ? onOpenRepo : null}
      onOpenPulls={() => {
        if (selectedNumber) handleBack();
      }}
      onOpenDeployments={onOpenDeployments}
      showDeployments={repositoryTabs(project).includes('deployments')}
    >
      {children}
    </GitHubRepoChrome>
  );

  // Detail view
  if (selectedNumber) {
    if (detailLoading && !detail) {
      return wrapChrome(
        <div className="flex items-center justify-center py-16">
          <Loader2 size={24} className="animate-spin text-gh-muted" />
        </div>,
      );
    }
    if (detailError && !detailLoading) {
      return wrapChrome(
        <div className="flex flex-col items-center justify-center gap-3 py-12">
          <AlertCircle size={24} className="text-gh-danger" />
          <p className="text-gh-danger text-sm text-center">{detailError}</p>
          <div className="flex gap-2">
            <button type="button" onClick={() => loadDetail(selectedNumber)} className="gh-btn">
              Retry
            </button>
            <button type="button" onClick={handleBack} aria-label="Back to list" className="gh-btn">
              <ArrowLeft size={14} />
              Back
            </button>
          </div>
        </div>,
      );
    }
    if (detail) {
      return wrapChrome(
        <PrDetail
          detail={detail}
          onBack={handleBack}
          onRefresh={handleRefresh}
          refreshing={refreshing || detailLoading}
          onResolve={handleResolve}
          resolving={resolving}
          onMerge={handleMerge}
          merging={mergingDetail}
          agentId={resolveAgentId}
          reviewAgentId={
            project?.agents?.find((a: any) => a.active !== false && a.role !== 'reviewer')?.id
          }
          spawnedSessionId={sessionSpawnedByPr[selectedNumber] || null}
          onOpenSession={onOpenSession}
          projectId={projectId}
          onToast={onToast}
          onOpenCard={onOpenCard}
          onOpenEpic={onOpenEpic}
        />,
      );
    }
  }

  // List view
  return wrapChrome(
    <div className="w-full">
      <div className="flex items-center gap-2 mb-4 flex-wrap">
        <div className="flex-1 min-w-[12rem] flex items-center gap-2 bg-gh-inset border border-gh-border rounded-md px-3 py-1.5">
          <Search size={14} className="text-gh-muted flex-shrink-0" />
          <input
            value={searchQuery}
            onChange={(e: any) => setSearchQuery(e.target.value)}
            aria-label="Search pull requests"
            className="flex-1 bg-transparent text-sm text-gh-fg focus:outline-none"
          />
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          <button
            type="button"
            onClick={handleResolveAll}
            disabled={
              !resolveAgentId ||
              visiblePulls.length === 0 ||
              bulkResolving ||
              resolvingFromList != null ||
              loading
            }
            data-testid="resolve-all-button"
            title={
              !resolveAgentId
                ? 'No agents configured'
                : visiblePulls.length === 0
                  ? 'No pull requests to resolve'
                  : `Run Resolve PR once for each of the ${visiblePulls.length} shown pull request(s) (one session per PR)`
            }
            className="gh-btn"
          >
            {bulkResolving ? (
              <Loader2 size={14} className="animate-spin text-gray-400" />
            ) : (
              <Wrench size={14} className="text-gray-400" />
            )}
            Resolve all
          </button>
          <button
            type="button"
            onClick={handleRefresh}
            disabled={refreshing || loading || bulkResolving}
            className="gh-btn"
          >
            <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} />
            Refresh
          </button>
          {isHostedProject && (
            <button
              type="button"
              onClick={() => setShowNewPr((v: any) => !v)}
              data-testid="new-pr-button"
              className="gh-btn-primary gh-btn"
            >
              <GitPullRequest size={14} />
              New pull request
            </button>
          )}
        </div>
      </div>

      {showNewPr && isHostedProject && (
        <NewPrPanel
          projectId={projectId}
          onCreate={handleCreatePrFromBranch}
          onClose={() => setShowNewPr(false)}
          excludedBranches={openPrHeadBranches}
        />
      )}

      {/* GitHub-style "Compare & pull request" banners for recent pushes */}
      {visibleRecentPushes.map((push: any) => (
        <RecentPushBanner
          key={push.branch}
          push={push}
          onCreate={handleCreatePrFromBranch}
          projectId={projectId}
        />
      ))}

      {/* State tabs */}
      <div className="border border-gh-border rounded-xl overflow-hidden bg-gh-canvas">
        <div className="flex items-center gap-1 px-4 py-2 bg-gh-subtle border-b border-gh-border flex-wrap">
          {STATE_TABS.filter((t: any) => t.key !== 'all').map((tab: any) => {
            const count = tab.key === 'open' ? openPrCount : closedPrCount;
            const active = requestedState === tab.key;
            return (
              <button
                type="button"
                key={tab.key}
                onClick={() => {
                  setState(tab.key);
                  setPage(1);
                  setSearchQuery(tab.key === 'open' ? 'is:pr is:open' : 'is:pr is:closed');
                }}
                className={`flex items-center gap-1.5 px-2 py-1 text-sm rounded-md ${
                  active ? 'font-semibold text-gh-fg' : 'text-gh-muted hover:text-gh-fg'
                }`}
              >
                {tab.key === 'open' ? (
                  <GitPullRequest size={14} className={active ? 'text-gh-success' : ''} />
                ) : (
                  <CheckCircle2 size={14} className={active ? 'text-gh-done' : ''} />
                )}
                {count != null ? `${count} ${tab.label}` : tab.label}
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => {
              setState('all');
              setPage(1);
              setSearchQuery('is:pr');
            }}
            className={`px-2 py-1 text-sm rounded-md ${
              requestedState === 'all'
                ? 'font-semibold text-gh-fg'
                : 'text-gh-muted hover:text-gh-fg'
            }`}
          >
            All
          </button>
          <span className="flex-1" />
          <span className="text-xs text-gh-muted hidden sm:inline">Sort: Newest</span>
        </div>

        {loading && pulls.length === 0 && (
          <div className="flex items-center justify-center py-16">
            <Loader2 size={24} className="animate-spin text-gray-500" />
          </div>
        )}

        {!loading && error && (
          <div className="bg-red-500/10 border border-red-500/20 rounded-lg p-4 flex items-start gap-2">
            <AlertCircle size={16} className="text-red-400 mt-0.5 flex-shrink-0" />
            <div className="flex-1 text-sm">
              <p className="text-red-400 font-medium">
                Failed to load pull requests{page > 1 ? ` (page ${page})` : ''}
              </p>
              <p className="text-gray-400 mt-1">{error}</p>
            </div>
            <div className="flex items-center gap-3">
              {/* A page that will not load must not be a dead end. */}
              {page > 1 && (
                <button
                  type="button"
                  onClick={() => setPage(1)}
                  className="text-sm text-red-300 hover:text-red-100 underline"
                >
                  First page
                </button>
              )}
              <button
                type="button"
                onClick={loadList}
                className="text-sm text-red-300 hover:text-red-100 underline"
              >
                Retry
              </button>
            </div>
          </div>
        )}

        {!loading && !error && pulls.length === 0 && page === 1 && (
          <div className="text-center py-16">
            <GitPullRequest size={48} className="mx-auto text-gray-600 mb-4" />
            <h3 className="text-lg font-medium text-gray-300 mb-2">No {state} pull requests</h3>
            <p className="text-gray-500 text-sm max-w-md mx-auto">
              Once this project&apos;s repo has PRs in the <code>{state}</code> state, they&apos;ll
              show up here.
            </p>
          </div>
        )}

        {/* Page past the end (PRs merged or closed since the page loaded). */}
        {!loading && !error && pulls.length === 0 && page > 1 && (
          <div className="text-center py-16">
            <GitPullRequest size={48} className="mx-auto text-gray-600 mb-4" />
            <h3 className="text-lg font-medium text-gray-300 mb-2">Nothing on page {page}</h3>
            <button
              type="button"
              onClick={() => setPage(1)}
              className="text-sm text-blue-400 hover:text-blue-300 underline"
            >
              Back to the first page
            </button>
          </div>
        )}

        {visiblePulls.length > 0 &&
          visiblePulls.map((pr: any) => (
            <PrListItem
              key={pr.number}
              pr={pr}
              onOpen={() => handleSelect(pr)}
              onResolveRow={handleResolveFromList}
              onMergeRow={handleMergeFromList}
              resolveAgentId={resolveAgentId}
              resolvingThisRow={resolvingFromList === pr.number}
              mergingThisRow={mergingFromList === pr.number}
              bulkResolving={bulkResolving}
              spawnedSessionId={sessionSpawnedByPr[pr.number] || null}
              onOpenSession={onOpenSession}
              onOpenEpic={onOpenEpic}
            />
          ))}
      </div>

      {/* Rendered on the error path too — Previous is how the user steps back
            off a page that will not load. */}
      {searching && !loading && !error && (
        <p className="text-xs text-gh-muted mt-3" data-testid="pr-search-summary">
          {visiblePulls.length} result{visiblePulls.length === 1 ? '' : 's'} for{' '}
          {searchSummaryLabel}.
          {searchTruncated
            ? ` Searched the most recent ${SEARCH_PAGE_SIZE * SEARCH_MAX_PAGES} pull requests only.`
            : ''}
        </p>
      )}
      {!searching && (page > 1 || hasMore) && (
        <div className="flex items-center justify-between gap-3 mt-4">
          <button
            type="button"
            disabled={page <= 1 || loading}
            onClick={() => setPage((p: number) => Math.max(1, p - 1))}
            className="px-3 py-1.5 rounded-lg text-sm font-medium bg-gray-800 text-gray-300 hover:bg-gray-700 hover:text-white disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-gray-800 disabled:hover:text-gray-300"
          >
            Previous
          </button>
          <span className="text-sm text-gray-500">Page {page}</span>
          <button
            type="button"
            disabled={!hasMore || loading}
            onClick={() => setPage((p: number) => p + 1)}
            className="px-3 py-1.5 rounded-lg text-sm font-medium bg-gray-800 text-gray-300 hover:bg-gray-700 hover:text-white disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-gray-800 disabled:hover:text-gray-300"
          >
            Next
          </button>
        </div>
      )}
    </div>,
  );
}

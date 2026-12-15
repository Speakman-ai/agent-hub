/**
 * Quick-reply chips from an `agenthub:suggest-replies` block. Tapping one
 * sends its text as the user's reply.
 */
export default function SuggestedReplies({
  replies,
  onPick,
  agentColor,
}: {
  replies: readonly string[];
  onPick: (reply: string) => void;
  agentColor?: string | null;
}) {
  if (replies.length === 0) return null;
  return (
    <div
      className="mb-2 flex flex-wrap gap-2"
      role="group"
      aria-label="Suggested replies"
      data-testid="suggested-replies"
    >
      {replies.map((reply) => (
        <button
          key={reply}
          type="button"
          onClick={() => onPick(reply)}
          className="max-w-full truncate rounded-full border border-gray-700 bg-gray-800/70 px-3 py-1 text-sm text-gray-100 hover:bg-gray-700 focus:outline-none focus-visible:ring-2"
          style={agentColor ? { borderColor: `${agentColor}66` } : undefined}
          title={reply}
          data-testid="suggested-reply"
        >
          {reply}
        </button>
      ))}
    </div>
  );
}

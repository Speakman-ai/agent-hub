/**
 * Replaces an engine's "Sign out" button on the local desktop app, where
 * agents use the CLI login already on the computer and the Hub never signs it
 * out or deletes it.
 */
export default function LocalCliLoginNote() {
  return (
    <span className="text-xs text-gray-400">
      Uses the CLI login on this computer. Sign out with the CLI in a terminal.
    </span>
  );
}

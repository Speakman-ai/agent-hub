# Run short checks next to the review

Finalize starts the jobs of `.agent-hub/ci.yaml` after the review approves, and
reports a failure when the whole round is over. A job that fails on a one-line
mistake can run earlier. Name it in `.agent-hub/first-jobs.yaml`:

```yaml
version: 1
jobs: [lint]
```

- The named jobs start as soon as the branch is rebased, next to the review. Jobs
  they `need`, and warm-up jobs, run with them.
- When one fails, the agent gets that failure and the review's findings in one fix
  turn. The other jobs are not started in that round.
- When they pass, the result counts for the checks round. They run again only on a
  new commit.
- When no runner can be had, the review goes on, and the jobs run with the others
  after the approval.

Without the file all jobs start after the approval.

## Which jobs to name

Every other job waits for the first jobs, also when the review is done sooner. So
each approved round gets longer by the time a first job takes beyond the review.
Name a job that takes about as long as a review, with its installs, and that does
fail now and then. Split a job when only part of it is quick.

The file is separate from `ci.yaml` because an older Hub refuses a `ci.yaml` with a
setting it does not know. It ignores a file it does not know.

## What to expect: the example of this repository

An estimate from 127 checks rounds of December 2026 (medians: review 46 seconds,
first job `consistency` 58 seconds with installs, whole checks round almost 9 minutes):

- **When the first job fails**, the agent hears of it about 12 to 21 minutes sooner,
  judged by the 5 rounds in which it failed. When the review has findings in that
  round too, one fix turn, one review and one checks round less are needed.
- **When it passes**, an approved round takes about 40 seconds longer, and 60 on
  average, because the other jobs wait for it.

At that failure rate the waiting time about evens out. The gain is the rounds that
are no longer needed.

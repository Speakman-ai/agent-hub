/** Key for one expanded job instance; matches the job runner's instance identity. */
export function jobInstanceKey(jobId: string, matrixKey: string): string {
  return `${jobId}\u0000${matrixKey}`;
}

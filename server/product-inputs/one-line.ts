/** A title as one short line that cannot open a heading, a list or a code fence. */
export const oneLineTitle = (text: string, max = 120): string => {
  const line = text
    .replace(/[\s`]+/g, ' ')
    .replace(/[<>]/g, '')
    .trim();
  return line.length <= max ? line : `${line.slice(0, max - 3).trimEnd()}...`;
};

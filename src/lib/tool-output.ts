import type { Content, ContentResult } from 'fastmcp';

export const structuredResult = (
  content: Content[] | ContentResult,
  structuredContent: object,
): ContentResult => {
  const result = Array.isArray(content) ? { content } : content;
  if (result.structuredContent !== undefined) return result;
  return {
    ...result,
    structuredContent: structuredContent as Record<string, unknown>,
  };
};

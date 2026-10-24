const STANDALONE_ROUTE_PATTERNS: RegExp[] = [
  /^\/inbox$/,
  /^\/inbox\/[^/]+\/(permission|pi-approval|question)\/[^/]+$/,
  /^\/shares$/,
  /^\/notifications$/,
  /^\/sessions\/[^/]+\/todos$/,
  /^\/sessions\/[^/]+\/tools\/.+$/,
  /^\/sessions\/[^/]+\/thinking\/.+$/,
  /^\/sessions\/[^/]+\/subagents\/.+$/,
  /^\/devices\/[^/]+\/projects\/[^/]+\/sessions\/[^/]+\/todos$/,
  /^\/devices\/[^/]+\/projects\/[^/]+\/sessions\/[^/]+\/tools\/.+$/,
  /^\/devices\/[^/]+\/projects\/[^/]+\/sessions\/[^/]+\/thinking\/.+$/,
  /^\/devices\/[^/]+\/projects\/[^/]+\/sessions\/[^/]+\/subagents\/.+$/,
];

export function isStandaloneRoute(pathname: string): boolean {
  return STANDALONE_ROUTE_PATTERNS.some((pattern) => pattern.test(pathname));
}

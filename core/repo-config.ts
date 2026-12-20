/**
 * AntigravityBox 自有仓库单一事实源配置。
 *
 * 所有运行期远端数据订阅（词典热更新、定价基准同步、应用版本更新检查）均指向自有仓库，
 * 彻底脱离上游 Enzoo404/gravitybox 同步依赖，支持后续独立本地维护与发布。
 */

export const OWN_REPO_OWNER = 'kkgace';
export const OWN_REPO_NAME = 'antigravity-box';
export const OWN_REPO_BRANCH = 'main';
export const OWN_REPO_SLUG = `${OWN_REPO_OWNER}/${OWN_REPO_NAME}`;

export function buildOwnRepoFeedUrls(relativePath: string): string[] {
  const clean = relativePath.replace(/^\/+/, '');
  return [
    `https://raw.githubusercontent.com/${OWN_REPO_SLUG}/${OWN_REPO_BRANCH}/${clean}`,
    `https://cdn.jsdelivr.net/gh/${OWN_REPO_SLUG}@${OWN_REPO_BRANCH}/${clean}`,
    `https://api.github.com/repos/${OWN_REPO_SLUG}/contents/${clean}?ref=${OWN_REPO_BRANCH}`,
  ];
}

export function isOwnRepoFeedPath(hostname: string, pathname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'raw.githubusercontent.com') {
    return pathname.startsWith(`/${OWN_REPO_SLUG}/${OWN_REPO_BRANCH}/`);
  }
  if (host === 'cdn.jsdelivr.net') {
    return pathname.startsWith(`/gh/${OWN_REPO_SLUG}@${OWN_REPO_BRANCH}/`);
  }
  if (host === 'api.github.com') {
    return pathname.startsWith(`/repos/${OWN_REPO_SLUG}/contents/`);
  }
  return false;
}

export const OWN_LATEST_RELEASE_API_URL = `https://api.github.com/repos/${OWN_REPO_SLUG}/releases/latest`;
export const OWN_RELEASES_PAGE_URL = `https://github.com/${OWN_REPO_SLUG}/releases`;

// AntigravityBox M2 E2E — HUD 与 L2 皮肤注入运行时（非侵入式）。
// 在真实环境下启动 HudService：验证 hud-runtime.js 与 skin.js 注入包就绪、CDP 发现与状态机。
// 绝不重启/修改正在运行的 Antigravity（安全重启协议仅在渲染层用户确认后触发）。
import { stateDir, defaultGeminiDir } from '../dist/windows/paths.js';
import { applicationTarget } from '../dist/core/application-target.js';
import { HudService } from '../dist/electron/hud.js';

const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

const target = applicationTarget();

// 1. 双运行时注入包就绪且包含各自运行时契约
{
  const { readFile } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const { dirname, join } = await import('node:path');
  const here = dirname(fileURLToPath(import.meta.url));
  const hudRuntimePath = join(here, '..', 'dist', 'core', 'hud-runtime.js');
  const skinRuntimePath = join(here, '..', 'dist', 'core', 'skin.js');
  try {
    const [hudRuntime, skinRuntime] = await Promise.all([
      readFile(hudRuntimePath, 'utf8'),
      readFile(skinRuntimePath, 'utf8'),
    ]);
    const hasHud = hudRuntime.includes('bootstrapGravityBoxHud') && hudRuntime.includes('HUD_I18N');
    const hasSkin = skinRuntime.includes('__AGBOX_SKIN_V1__');
    record(
      'runtime.bundles',
      hasHud && hasSkin,
      `hudBytes=${hudRuntime.length} skinBytes=${skinRuntime.length} hud=${hasHud} skin=${hasSkin}`,
    );
  } catch (error) {
    record('runtime.bundles', false, error.message);
  }
}

// 2. HUD 服务真实启动 → CDP 状态机
{
  let statusUpdate = null;
  const hud = new HudService(
    target.appPath,
    target.profile,
    defaultGeminiDir(),
    stateDir(),
    status => { statusUpdate = status; },
  );
  try {
    await hud.start();
    await new Promise(r => setTimeout(r, 6000));
    const status = await hud.status();
    const mode = String(status.mode ?? '');
    const meaningful = ['connected', 'legacy-blocked', 'debug-port-missing', 'waiting', 'waiting-window', 'paused', 'starting'];
    record('hud.state_machine', meaningful.includes(mode), `mode=${mode} appVersion=${status.appVersion ?? '?'} windows=${status.windows ?? 0} message=${String(status.message ?? '').slice(0, 40)}`);
    // 3. 语言切换链（运行时偏好持久化 + 控制器 locale）
    const langResult = await hud.setLanguage('zh-Hans');
    record('hud.language_set', langResult.locale === 'zh-Hans', `locale=${langResult.locale}`);
    // 4. HUD 开关
    await hud.setHudEnabled(false);
    const paused = await hud.status();
    record('hud.toggle_off', paused.hudEnabled === false, `hudEnabled=${paused.hudEnabled}`);
    await hud.setHudEnabled(true);
  } catch (error) {
    record('hud.state_machine', false, error.message);
  } finally {
    await hud.stop();
  }
  void statusUpdate;
}

console.log('\n====', results.filter(r => r.ok).length, '/', results.length, 'passed ====');
process.exit(results.every(r => r.ok) ? 0 : 1);

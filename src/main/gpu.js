'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * GPU 兼容模式必须早于 app ready 生效，因此这里不依赖 store（safeStorage 需 ready 后才可用），
 * 直接同步读取原始配置文件中的开关位。
 */
function rawConfigFile(app) {
  try {
    return path.join(app.getPath('userData'), 'config.json');
  } catch (err) {
    return '';
  }
}

function rawEnabled(app) {
  if (process.env.FNOS_GPU_COMPAT === '1') return true;
  if (process.argv.includes('--gpu-compat')) return true;
  const file = rawConfigFile(app);
  if (!file) return false;
  try {
    if (!fs.existsSync(file)) return false;
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    return !!(json && json.settings && json.settings.gpuCompatible);
  } catch (err) {
    return false;
  }
}

/* 3.7.0 BUG-IPC-11：enable-features 是"逗号清单"型开关，appendSwitch 会整串覆盖。
   其它模块（或 Electron 自身）已经追加过的特性项会被这里顶掉，表现为硬件解码/合成部分失效。
   因此先读回现有值，合并去重后再写。 */
function mergeFeature(app, feature) {
  const current = app.commandLine.hasSwitch('enable-features')
    ? String(app.commandLine.getSwitchValue('enable-features') || '')
    : '';
  const list = current.split(',').map((item) => item.trim()).filter(Boolean);
  if (list.includes(feature)) return;
  list.push(feature);
  app.commandLine.appendSwitch('enable-features', list.join(','));
}

function apply(app) {
  if (!rawEnabled(app)) return false;
  try {
    app.disableHardwareAcceleration();
    app.commandLine.appendSwitch('disable-gpu-compositing');
    app.commandLine.appendSwitch('disable-zero-copy');
    mergeFeature(app, 'CanvasOopRasterization=false');
  } catch (err) {
    /* 3.7.0 BUG-IPC-12：开关没应用成功就不能返回 true。
       原实现异常分支照样 return true，上层据此认为"兼容模式已生效"，
       实际硬件加速仍然开启，用户遇到花屏/黑屏时完全查不出根因。 */
    return false;
  }
  return true;
}

module.exports = { apply, rawEnabled };

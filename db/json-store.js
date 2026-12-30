const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function readOptional(file) {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err; // 权限、磁盘等 I/O 错误不能按新安装或内容损坏处理。
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validDatabase(value, defaults) {
  if (!isRecord(value) || !isRecord(value.admin) || !isRecord(value.settings)) return false;
  if (typeof value.admin.setup !== 'boolean') return false;
  if (value.admin.setup && (typeof value.admin.password !== 'string' || !value.admin.password)) return false;
  if (!Array.isArray(value.pages) || !Array.isArray(value.categories)) return false;
  // 允许旧版本缺少后来增加的字段，但不能把结构错误的库当作空库补全。
  for (const [key, defaultValue] of Object.entries(defaults)) {
    if (!(key in value)) continue;
    if (Array.isArray(defaultValue)) {
      if (!Array.isArray(value[key]) || !value[key].every(isRecord)) return false;
    } else if (!isRecord(value[key])) return false;
  }
  return true;
}

function parseSnapshot(bytes, defaults) {
  if (!bytes) return null;
  let value;
  // 宽松解码会把损坏字节替换成 U+FFFD，仍可能解析成功并污染恢复副本。
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return null; }
  return validDatabase(value, defaults) ? value : null;
}

function writeSynced(file, bytes) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

async function writeSyncedAsync(file, bytes) {
  const handle = await fs.promises.open(file, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function removeTemp(file) {
  try { fs.unlinkSync(file); } catch (err) {
    if (err.code !== 'ENOENT') console.warn('数据库临时文件清理失败', err.code);
  }
}

// 同一目录内原子替换。两次重命名之间若进程被杀，下次启动以完整主库为准。
function commit(file, temp) {
  fs.renameSync(temp, file);
  fs.renameSync(temp + '.recovery', file + '.recovery');
  syncDirectory(file);
}

function syncDirectory(file) {
  if (process.platform !== 'win32') {
    const dir = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  }
}

function createJsonStore(file, defaults) {
  let generation = 0;
  let recovered = false;
  const prefix = path.basename(file) + '.pending-';

  function load() {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    const primary = readOptional(file);
    const mirror = readOptional(file + '.recovery');
    if (!primary && !mirror) {
      if (fs.existsSync(file + '.delta.sqlite')) throw new Error('仅找到增量库，缺少完整快照，已停止启动');
      return { data: structuredClone(defaults), needsSave: true };
    }

    let data = parseSnapshot(primary, defaults);
    if (!data) {
      data = parseSnapshot(mirror, defaults);
      if (!data) throw new Error('数据库及恢复副本均不可用，已停止启动并保留原文件');
      if (primary) writeSynced(file + '.corrupt-' + randomUUID(), primary);
      recovered = true;
      console.warn('数据库主文件缺失或损坏，已读取恢复副本');
    }

    // 单进程库只清理上次异常退出遗留的专用暂存文件。
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(prefix) && /^[\da-f-]{36}(\.recovery)?$/.test(name.slice(prefix.length))) {
        removeTemp(path.join(dir, name));
      }
    }
    return { data, needsSave: recovered || !mirror || !primary.equals(mirror) };
  }

  function serialize(data) {
    if (!validDatabase(data, defaults)) throw new Error('数据库结构异常，已阻止覆盖有效快照');
    return Buffer.from(JSON.stringify(data, null, 2));
  }

  function saveSync(data) {
    generation++;
    const bytes = serialize(data);
    const temp = file + '.pending-' + randomUUID();
    try {
      writeSynced(temp, bytes);
      writeSynced(temp + '.recovery', bytes);
      commit(file, temp);
    } finally {
      removeTemp(temp);
      removeTemp(temp + '.recovery');
    }
  }

  async function save(data) {
    const current = ++generation;
    const bytes = serialize(data);
    const temp = file + '.pending-' + randomUUID();
    try {
      await writeSyncedAsync(temp, bytes);
      if (current !== generation) return;
      await writeSyncedAsync(temp + '.recovery', bytes);
      // 同步保存可在任意 await 期间抢先完成，旧快照不得再次提交。
      if (current === generation) commit(file, temp);
    } finally {
      removeTemp(temp);
      removeTemp(temp + '.recovery');
    }
  }

  // 管理员主动重置前单独留一份上一版，日常保存不会覆盖这个文件。
  function backupBeforeReset(data) {
    const temp = file + '.pending-' + randomUUID();
    try {
      writeSynced(temp, serialize(data));
      fs.renameSync(temp, file + '.before-reset');
      syncDirectory(file);
    } finally {
      removeTemp(temp);
    }
  }

  return { load, save, saveSync, backupBeforeReset, get recovered() { return recovered; } };
}

module.exports = { createJsonStore };

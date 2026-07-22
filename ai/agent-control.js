/**
 * AI Agent 全局运行控制。
 *
 * ai_agent_enabled 是最高优先级总开关；ai_loop_enabled 仅控制自动调度。
 * 运行代次用于保证“关闭后立即重开”时，旧任务也不能继续提交结果。
 */
const { AsyncLocalStorage } = require('node:async_hooks');

const AI_AGENT_SETTING_KEY = 'ai_agent_enabled';
const AI_LOOP_SETTING_KEY = 'ai_loop_enabled';
const AI_AGENT_DISABLED_CODE = 'AI_AGENT_DISABLED';
const AI_AGENT_DISABLED_MESSAGE = 'AI Agent 总开关已关闭，网站当前仅保留浏览功能';

const operationStorage = new AsyncLocalStorage();
let runtimeEpoch = 0;
let runtimeController = new AbortController();

class AIAgentDisabledError extends Error {
  constructor(message = AI_AGENT_DISABLED_MESSAGE) {
    super(message);
    this.name = 'AIAgentDisabledError';
    this.code = AI_AGENT_DISABLED_CODE;
  }
}

function readSetting(key, options = {}) {
  if (typeof options.getSetting === 'function') return options.getSetting(key);
  return require('../db/database').getSetting(key);
}

function isAIAgentEnabled(options = {}) {
  try {
    // 缺失字段代表旧数据库，保持历史行为，避免升级后意外停站。
    return String(readSetting(AI_AGENT_SETTING_KEY, options) ?? '1') !== '0';
  } catch (err) {
    // 纯函数单测和启动初始化前尚未装载 JSON 数据；此时其它 DB 调用同样无法发起真实任务。
    if (err?.message === '数据库未初始化') return true;
    // 无法确认运行权限时宁可停止 Agent，前台浏览不依赖此判断。
    return false;
  }
}

function isAIAgentAutomationEnabled(options = {}) {
  if (!isAIAgentEnabled(options)) return false;
  try {
    return String(readSetting(AI_LOOP_SETTING_KEY, options) ?? '0') === '1';
  } catch {
    return false;
  }
}

function getAIAgentRuntimeEpoch() {
  // 嵌套 Agent 必须继承所属任务的代次，不能在“关闭后立即重开”时偷换成新代次。
  return currentOperationEpoch() ?? runtimeEpoch;
}

function currentOperationEpoch() {
  return operationStorage.getStore()?.epoch;
}

function assertAIAgentEnabled(options = {}) {
  if (!isAIAgentEnabled(options)) throw new AIAgentDisabledError();
  // 已在任务上下文中时，调用方不能用显式参数覆盖旧任务代次。
  const expectedEpoch = currentOperationEpoch() ?? options.epoch;
  if (expectedEpoch !== undefined && expectedEpoch !== runtimeEpoch) {
    throw new AIAgentDisabledError('AI Agent 任务已因总开关切换而取消');
  }
  return true;
}

function isAIAgentDisabledError(err) {
  return err?.code === AI_AGENT_DISABLED_CODE || err instanceof AIAgentDisabledError;
}

function runAIAgentOperation(fn, options = {}) {
  const existingEpoch = currentOperationEpoch();
  const epoch = existingEpoch ?? options.epoch ?? runtimeEpoch;
  assertAIAgentEnabled({ ...options, epoch });
  if (existingEpoch !== undefined) return fn();
  return operationStorage.run({ epoch }, fn);
}

function combineAbortSignals(signals) {
  const activeSignals = signals.filter(Boolean);
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(activeSignals);
  const controller = new AbortController();
  for (const signal of activeSignals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

function createAIAgentRequestSignal(timeoutMs, options = {}) {
  assertAIAgentEnabled(options);
  const signals = [runtimeController.signal];
  const timeout = Number(timeoutMs);
  if (Number.isFinite(timeout) && timeout > 0) signals.push(AbortSignal.timeout(timeout));
  return combineAbortSignals(signals);
}

function stopAIAgentRuntime() {
  runtimeEpoch += 1;
  if (!runtimeController.signal.aborted) {
    runtimeController.abort(new AIAgentDisabledError('AI Agent 总开关已关闭，正在取消运行中的任务'));
  }
}

function resumeAIAgentRuntime() {
  if (runtimeController.signal.aborted) runtimeController = new AbortController();
  return runtimeEpoch;
}

module.exports = {
  AI_AGENT_SETTING_KEY,
  AI_LOOP_SETTING_KEY,
  AI_AGENT_DISABLED_CODE,
  AI_AGENT_DISABLED_MESSAGE,
  AIAgentDisabledError,
  isAIAgentEnabled,
  isAIAgentAutomationEnabled,
  assertAIAgentEnabled,
  isAIAgentDisabledError,
  runAIAgentOperation,
  createAIAgentRequestSignal,
  getAIAgentRuntimeEpoch,
  stopAIAgentRuntime,
  resumeAIAgentRuntime,
};

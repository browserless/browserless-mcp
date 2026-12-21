import {
  PerformanceViewSchema,
  PerformancePendingSchema,
  previewPerformanceInput,
} from '../lib/performance-summary.js';
import { CHAT_HANDOFF_MAX_RECORDS, scrubUrl } from '../lib/chat-handoff.js';
import { chatSupported, mountChatAction } from './chat-action.mjs';
import './performance.css';

export function mountPerformancePreview(root) {
  root.innerHTML = `<div class="perf-preview"><header class="perf-heading"><span class="perf-brand" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 19a10 10 0 1 1 16 0M12 12l5-5M4 12h2m12 0h2M12 2v2"/><circle cx="12" cy="12" r="1.5"/></svg></span><div><h1>Running performance audit</h1><p data-role="target" hidden></p></div><span class="perf-device" data-role="device" hidden></span></header><p data-role="categories" hidden></p><div class="perf-progress" role="progressbar" aria-label="Lighthouse audit in progress"></div><p class="perf-status" role="status" aria-live="polite">Preparing audit…</p></div>`;
  return {
    update(args, { complete }) {
      const next = previewPerformanceInput(args);
      const labels = {
        target: next.target,
        device:
          next.device === null
            ? null
            : next.device === 'mobile'
              ? 'Mobile'
              : 'Desktop',
        categories: next.categories.map(({ title }) => title).join(', '),
      };
      for (const [role, value] of Object.entries(labels)) {
        if (!complete && !value) continue;
        const element = root.querySelector(`[data-role="${role}"]`);
        element.textContent = value ?? '';
        element.hidden = !value;
      }
      if (complete)
        root.querySelector('.perf-status').textContent =
          'Running Lighthouse audit… This usually takes 30 seconds to 2 minutes.';
    },
    dispose() {
      root.replaceChildren();
    },
  };
}

const rating = (score) =>
  score === null
    ? 'Unavailable'
    : score >= 90
      ? 'Good'
      : score >= 50
        ? 'Needs improvement'
        : 'Poor';
const tone = (score) =>
  score === null
    ? 'unavailable'
    : score >= 90
      ? 'good'
      : score >= 50
        ? 'warn'
        : 'poor';
const node = (tag, className, text) => {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
};

const PERFORMANCE_POLL_MS = 2000;

function mountPerformanceAudit(root, rawPayload, app, onResult) {
  const pending = PerformancePendingSchema.parse(rawPayload);
  const controller = new AbortController();
  const preview = mountPerformancePreview(root);
  preview.update(pending.input, { complete: true });
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Stop waiting';
  cancel.dataset.role = 'cancel-audit';
  root.querySelector('.perf-preview').append(cancel);
  const fail = (text) =>
    onResult({ isError: true, content: [{ type: 'text', text }] });
  cancel.addEventListener(
    'click',
    () => {
      controller.abort();
      fail(
        'Stopped waiting for the performance audit. It keeps running on the server.',
      );
    },
    { signal: controller.signal },
  );
  const deadline = Date.now() + pending.requestTimeoutMs;
  let timer;
  const poll = async () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0)
      return fail('The performance audit did not finish in time.');
    try {
      const result = await app.callServerTool(
        {
          name: 'browserless_performance_result',
          arguments: { auditRef: pending.auditRef },
        },
        { signal: controller.signal, timeout: remaining },
      );
      if (controller.signal.aborted) return;
      if (result.isError) return onResult(result);
      if (!result.structuredContent) {
        timer = setTimeout(poll, PERFORMANCE_POLL_MS);
        return;
      }
      const report = PerformanceViewSchema.parse(result.structuredContent);
      void app
        .updateModelContext({
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                auditRef: pending.auditRef,
                ...report,
                url: previewPerformanceInput({ url: report.url }).target,
              }),
            },
          ],
        })
        .catch(() => {
          /* Completed results remain readable through browserless_performance_result. */
        });
      onResult({
        ...result,
        _meta: { ...result._meta, auditRef: pending.auditRef },
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      fail(error.message || 'The performance audit could not be completed.');
    }
  };
  // A separate task lets the shell render before the first read.
  timer = setTimeout(poll, 0);
  return {
    acceptResult(result) {
      return (
        result.structuredContent?.kind === 'performance-pending' &&
        result.structuredContent.auditRef === pending.auditRef
      );
    },
    dispose() {
      clearTimeout(timer);
      controller.abort();
      preview.dispose();
    },
  };
}

export function mountPerformance(root, rawPayload, app, onResult, auditRef) {
  if (rawPayload?.kind === 'performance-pending')
    return mountPerformanceAudit(root, rawPayload, app, onResult);
  // Some hosts mount the widget without declaring MCP Apps support, so the
  // server sends them the text-only result with no structured report.
  if (rawPayload === undefined) {
    root.innerHTML =
      '<header class="perf-heading"><div><h1>Performance report</h1></div></header><p class="perf-empty">The audit results are in the conversation.</p>';
    return { dispose() {} };
  }
  const report = PerformanceViewSchema.parse(rawPayload);
  const controller = new AbortController();
  const chatEnabled = chatSupported(app);
  root.innerHTML = `<header class="perf-heading"><span class="perf-brand" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 19a10 10 0 1 1 16 0M12 12l5-5M4 12h2m12 0h2M12 2v2"/><circle cx="12" cy="12" r="1.5"/></svg></span><div><h1>Performance report</h1><p data-role="website"></p></div><span class="perf-device" data-role="device"></span></header><div class="perf-scores" role="group" aria-label="Select audit category"></div><section class="perf-lab" aria-label="Lighthouse lab metrics"><div class="perf-section-heading"><h2>Lab metrics</h2><span data-role="lab-device"></span></div><dl class="perf-metrics"></dl><p class="perf-lab-note">Single lab run. INP is not measured; TBT is a responsiveness proxy.</p></section>${chatEnabled ? '<div data-role="audit-actions"></div>' : ''}<details class="perf-findings" aria-label="Failing audits"><summary class="perf-findings-heading"><span data-role="findings-title">Failing audits</span><span data-role="findings-count"></span></summary><div class="perf-findings-body"></div></details>${chatEnabled ? '<div data-role="chat-host"></div>' : ''}<footer><span data-role="version"></span><span>Browserless</span></footer>`;
  const $ = (selector) => root.querySelector(selector);
  const chat =
    chatEnabled && mountChatAction($('[data-role="chat-host"]'), app);
  const auditActions = $('[data-role="audit-actions"]');
  const handoff = chat && {
    tool: 'browserless_performance',
    view: 'performance',
    details: {
      url: scrubUrl(report.url),
      ...(report.device ? { device: report.device } : {}),
      ...(typeof auditRef === 'string' && /^[0-9a-f-]{36}$/i.test(auditRef)
        ? { auditRef, fullReportTool: 'browserless_performance_result' }
        : {}),
    },
  };
  let website = report.url;
  try {
    const url = new URL(report.url);
    website = url.hostname + (url.pathname === '/' ? '' : url.pathname);
  } catch {
    /* Show the supplied label as text if the report URL is malformed. */
  }
  $('[data-role="website"]').textContent = website;
  $('[data-role="device"]').textContent =
    report.device === 'mobile' ? 'Mobile' : 'Desktop';
  $('[data-role="device"]').hidden = report.device === null;
  $('[data-role="lab-device"]').textContent = report.device
    ? `${report.device === 'mobile' ? 'Mobile' : 'Desktop'} · Lab data`
    : 'Lab data';
  $('[data-role="version"]').textContent =
    `Lighthouse${report.version ? ` ${report.version}` : ''} · Single lab run`;
  $('.perf-lab').hidden = !report.metrics.length;
  for (const metric of report.metrics) {
    const row = node('div', 'perf-metric');
    row.append(node('dt', '', metric.title));
    const value = node('dd', '');
    const marker = node('span', `perf-marker ${tone(metric.score)}`);
    marker.setAttribute('aria-hidden', 'true');
    value.append(
      marker,
      document.createTextNode(metric.value ?? 'Unavailable'),
    );
    row.append(
      value,
      node(
        'small',
        '',
        metric.value === null
          ? 'Not measured'
          : metric.score === null
            ? 'Unrated'
            : rating(metric.score),
      ),
    );
    if (chat && metric.value !== null) {
      const button = node('button', 'perf-chat-action', 'Suggest fixes');
      button.type = 'button';
      button.dataset.role = 'suggest-metric';
      button.setAttribute('aria-label', `Suggest fixes for ${metric.title}`);
      button.addEventListener(
        'click',
        () =>
          chat.open({
            handoff: {
              ...handoff,
              request: `Suggest fixes to improve ${metric.title}.`,
              fields: [
                { key: 'id', kind: 'id' },
                { key: 'title', kind: 'text' },
                { key: 'value', kind: 'text' },
                { key: 'score', kind: 'number' },
              ],
              records: [metric],
            },
            message:
              'Suggest fixes for the metric I selected in my Browserless performance report.',
            previewLine: (record) =>
              `${record.title ?? ''}: ${record.value ?? ''}`,
          }),
        { signal: controller.signal },
      );
      row.append(button);
    }
    $('.perf-metrics').append(row);
  }
  let selectedCategory;
  const explain =
    chat && node('button', 'perf-chat-action', 'Explain these failing audits');
  if (explain) {
    explain.type = 'button';
    explain.dataset.role = 'explain-audits';
    explain.addEventListener(
      'click',
      () => {
        const { title, audits } = selectedCategory;
        chat.open({
          handoff: {
            ...handoff,
            request: `Explain the failing ${title} audits and suggest concrete fixes.`,
            details: { ...handoff.details, category: title },
            fields: [
              { key: 'id', kind: 'id' },
              { key: 'title', kind: 'text' },
              { key: 'description', kind: 'text' },
              { key: 'displayValue', kind: 'text' },
              { key: 'savings', kind: 'text' },
            ],
            records: audits.slice(0, CHAT_HANDOFF_MAX_RECORDS),
          },
          message:
            'Explain the failing audits I selected in my Browserless performance report and suggest fixes.',
          previewLine: (record) => record.title ?? '',
          note:
            audits.length > CHAT_HANDOFF_MAX_RECORDS
              ? `First ${CHAT_HANDOFF_MAX_RECORDS} of ${audits.length} failing audits.`
              : undefined,
        });
      },
      { signal: controller.signal },
    );
  }
  const buttons = new Map();
  function select(category) {
    if (chat) {
      chat.close();
      selectedCategory = category;
      auditActions.replaceChildren(
        ...(category.audits.length ? [explain] : []),
      );
    }
    for (const [id, button] of buttons)
      button.setAttribute('aria-pressed', String(id === category.id));
    $('.perf-findings').open = false;
    const findings = $('.perf-findings-body');
    findings.replaceChildren();
    $('[data-role="findings-title"]').textContent =
      `${category.title} · Failing audits`;
    $('[data-role="findings-count"]').textContent = String(
      category.audits.length,
    );
    if (!category.audits.length) {
      findings.append(
        node(
          'p',
          'perf-empty',
          category.score === null
            ? 'Lighthouse did not return a score for this category.'
            : 'No failing audit details were returned for this category.',
        ),
      );
      return;
    }
    for (const audit of category.audits) {
      const details = node('details', 'perf-audit');
      const summary = node('summary', '');
      summary.append(node('span', 'perf-audit-title', audit.title));
      if (audit.savings || audit.displayValue)
        summary.append(
          node('span', 'perf-saving', audit.savings ?? audit.displayValue),
        );
      const description = node('div', 'perf-audit-detail');
      if (audit.description)
        description.append(node('p', '', audit.description));
      if (audit.displayValue && audit.savings)
        description.append(node('p', '', audit.displayValue));
      if (!description.childNodes.length)
        description.append(
          node('p', '', 'No further details were returned for this audit.'),
        );
      details.append(summary, description);
      findings.append(details);
    }
  }
  for (const category of report.categories) {
    const button = node('button', 'perf-score');
    button.type = 'button';
    button.dataset.category = category.id;
    button.setAttribute(
      'aria-label',
      `${category.title}: ${category.score === null ? 'unavailable' : `${category.score} out of 100, ${rating(category.score)}`}`,
    );
    const gauge = node('span', `perf-gauge ${tone(category.score)}`);
    gauge.setAttribute('aria-hidden', 'true');
    // Only the validated numeric score enters SVG markup. Report text uses textContent.
    gauge.innerHTML = `<svg viewBox="0 0 80 80" fill="none"><circle class="perf-track" cx="40" cy="40" r="34" stroke-width="5"/><circle class="perf-arc" cx="40" cy="40" r="34" stroke-width="5" pathLength="100" stroke-dasharray="${category.score ?? 0} 100"/></svg>`;
    gauge.append(
      node(
        'span',
        'perf-number',
        category.score === null ? '—' : String(category.score),
      ),
    );
    button.append(
      gauge,
      node('span', 'perf-category', category.title),
      node('span', 'perf-rating', rating(category.score)),
    );
    button.addEventListener('click', () => select(category), {
      signal: controller.signal,
    });
    buttons.set(category.id, button);
    $('.perf-scores').append(button);
  }
  if (report.categories.length)
    select(
      report.categories.find((category) => category.id === 'performance') ??
        report.categories[0],
    );
  else
    $('.perf-findings-body').append(
      node(
        'p',
        'perf-empty',
        'No category results were returned for this audit.',
      ),
    );
  return {
    dispose() {
      controller.abort();
      if (chat) chat.dispose();
      root.replaceChildren();
    },
  };
}

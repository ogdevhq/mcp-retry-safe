import { SCENARIOS, runContract, type ScenarioId, type ScenarioRun, type Step } from './engine.js';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const scenarioList = $<HTMLDivElement>('scenario-list');
const summary = $<HTMLParagraphElement>('scenario-summary');
const protectedBox = $<HTMLInputElement>('protected');
const restartBox = $<HTMLInputElement>('restart');
const runButton = $<HTMLButtonElement>('run');
const timeline = $<HTMLOListElement>('timeline');
const chargeCount = $<HTMLSpanElement>('charge-count');
const chargeLabel = $<HTMLSpanElement>('charge-label');
const chargeList = $<HTMLUListElement>('charges');
const outcomeStatus = $<HTMLParagraphElement>('outcome-status');
const outcomeText = $<HTMLParagraphElement>('outcome-text');
const contractButton = $<HTMLButtonElement>('run-contract');
const contractList = $<HTMLOListElement>('contract');

// URL parameters let a recording start in a known state: ?scenario=lost&protected=1&restart=1&autorun
const params = new URLSearchParams(location.search);
let scenario: ScenarioId = (params.get('scenario') as ScenarioId | null) ?? 'lost';
if (!(scenario in SCENARIOS)) scenario = 'lost';
protectedBox.checked = params.get('protected') === '1';
restartBox.checked = params.get('restart') === '1';

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const stepDelay = Number(params.get('pace') ?? (reducedMotion ? 0 : 700));

const ACTOR_LABEL: Record<Step['actor'], string> = {
  agent: 'Agent',
  network: 'Network',
  server: 'MCP server',
  card: 'Card network',
  clock: 'Clock',
};

for (const [id, s] of Object.entries(SCENARIOS) as [ScenarioId, (typeof SCENARIOS)[ScenarioId]][]) {
  const label = document.createElement('label');
  const input = document.createElement('input');
  input.type = 'radio';
  input.name = 'scenario';
  input.value = id;
  input.checked = id === scenario;
  input.addEventListener('change', () => {
    scenario = id;
    syncControls();
  });
  label.append(input, document.createTextNode(s.title));
  scenarioList.append(label);
}

function syncControls() {
  summary.textContent = SCENARIOS[scenario].summary;
  // The slow-card scenario retries within one server's lifetime.
  const canRestart = scenario !== 'running';
  restartBox.disabled = !canRestart;
  restartBox.closest('label')?.classList.toggle('disabled', !canRestart);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stepItem(step: Step): HTMLLIElement {
  const li = document.createElement('li');
  li.className = `step actor-${step.actor} tone-${step.tone}`;
  const who = document.createElement('span');
  who.className = 'who';
  who.textContent = ACTOR_LABEL[step.actor];
  const body = document.createElement('div');
  const title = document.createElement('p');
  title.className = 'title';
  title.textContent = step.title;
  body.append(title);
  if (step.detail) {
    const detail = document.createElement('p');
    detail.className = 'detail';
    detail.textContent = step.detail;
    body.append(detail);
  }
  li.append(who, body);
  return li;
}

function renderCharges(run: Pick<ScenarioRun, 'charges'>, upTo: number) {
  const shown = run.charges.slice(0, upTo);
  chargeCount.textContent = String(shown.length);
  chargeLabel.textContent = shown.length === 1 ? 'charge' : 'charges';
  chargeCount.parentElement!.classList.toggle('double', shown.length > 1);
  chargeList.replaceChildren(
    ...shown.map((c) => {
      const li = document.createElement('li');
      li.innerHTML = `<span class="receipt"></span><span class="amount"></span>`;
      li.querySelector('.receipt')!.textContent = `${c.id} · ${c.customer}`;
      li.querySelector('.amount')!.textContent = `€${(c.amount / 100).toFixed(2)}`;
      return li;
    }),
  );
}

const STATUS_NOTE: Record<string, { label: string; tone: string }> = {
  executed: { label: 'executed', tone: 'neutral' },
  replayed: { label: 'replayed · no new charge', tone: 'good' },
  binding_mismatch: { label: 'binding_mismatch · refused', tone: 'good' },
  in_progress: { label: 'in_progress', tone: 'warn' },
  completed: { label: 'completed · recovered', tone: 'good' },
};

function renderOutcome(run: ScenarioRun) {
  outcomeStatus.replaceChildren();
  const status = run.final?.status;
  const chip = document.createElement('span');
  chip.className = 'chip';
  if (status) {
    const note = STATUS_NOTE[status] ?? { label: status, tone: 'neutral' };
    chip.textContent = note.label;
    chip.classList.add(`tone-${note.tone}`);
  } else if (run.final) {
    chip.textContent = 'no idempotency status';
    chip.classList.add(run.charges.length > 1 ? 'tone-bad' : 'tone-neutral');
  } else {
    chip.textContent = 'nothing: no answer';
    chip.classList.add('tone-bad');
  }
  outcomeStatus.append(chip);
  const verdict = run.charges.length > 1 ? ` The customer was charged ${run.charges.length} times.` : '';
  outcomeText.textContent = (run.final?.text ?? 'The agent still doesn’t know whether the customer was charged.') + verdict;
}

async function play() {
  runButton.disabled = true;
  contractButton.disabled = true;
  timeline.replaceChildren();
  renderCharges({ charges: [] }, 0);
  outcomeStatus.replaceChildren();
  outcomeText.textContent = 'Running…';
  try {
    const run = await SCENARIOS[scenario].run({ protected: protectedBox.checked, restart: restartBox.checked && scenario !== 'running' });
    let charged = 0;
    for (const step of run.steps) {
      if (step.actor === 'card' && step.title.startsWith('Card charged')) charged++;
      timeline.append(stepItem(step));
      renderCharges(run, charged);
      timeline.lastElementChild?.scrollIntoView({ block: 'nearest', behavior: reducedMotion ? 'auto' : 'smooth' });
      if (stepDelay) await sleep(stepDelay);
    }
    renderOutcome(run);
  } catch (error) {
    outcomeText.textContent = `The demo failed: ${String(error)}`;
  } finally {
    runButton.disabled = false;
    contractButton.disabled = false;
  }
}

async function playContract() {
  runButton.disabled = true;
  contractButton.disabled = true;
  contractList.replaceChildren();
  try {
    const results = await runContract();
    for (const r of results) {
      const li = document.createElement('li');
      li.className = r.pass ? 'pass' : 'fail';
      li.innerHTML = '<span class="mark" aria-hidden="true"></span><div><p class="title"><strong></strong> <span></span></p><p class="detail"></p></div>';
      li.querySelector('.mark')!.textContent = r.pass ? '✓' : '✗';
      li.querySelector('strong')!.textContent = `${r.id} ${r.pass ? 'pass' : 'FAIL'}`;
      li.querySelector('.title span')!.textContent = r.title;
      li.querySelector('.detail')!.textContent = r.evidence;
      contractList.append(li);
      if (stepDelay) await sleep(stepDelay / 2);
    }
  } catch (error) {
    const li = document.createElement('li');
    li.className = 'fail';
    li.textContent = `The contract run failed: ${String(error)}`;
    contractList.append(li);
  } finally {
    runButton.disabled = false;
    contractButton.disabled = false;
  }
}

runButton.addEventListener('click', play);
contractButton.addEventListener('click', playContract);
syncControls();
if (params.has('autorun')) void play();

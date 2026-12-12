import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const agentDir = mkdtempSync(join(tmpdir(), 'auto-model-test-'));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
const { default: autoModel } = await import('./index.ts');
after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

const configPath = join(agentDir, 'auto-model.json');
const config = {
  primary: { provider: 'primary', model: 'shared/model', thinking: 'high' },
  fallback: { provider: 'fallback', model: 'shared/model', thinking: 'medium' },
};
const models = [
  { provider: 'other', id: 'first' },
  { provider: 'fallback', id: 'shared/model' },
  { provider: 'primary', id: 'shared/model' },
];
const enter = '\r';
const down = '\x1b[B';
const escape = '\x1b';
const backspace = '\x7f';
const theme = { fg: (_color, text) => text, bold: (text) => text };

async function configure(slot, steps, available = models) {
  writeFileSync(configPath, JSON.stringify(config));
  const commands = new Map();
  autoModel({ on() {}, registerCommand: (name, command) => commands.set(name, command) });
  const dialogs = [
    (component) => {
      if (slot === 'fallback') component.handleInput(down);
      component.handleInput(enter);
    },
    ...steps,
  ];
  await commands.get('auto-model').handler('', {
    modelRegistry: { getAvailable: () => available },
    ui: {
      notify() {},
      custom: async (factory) => {
        let result;
        let finished = false;
        const component = factory({ requestRender() {} }, theme, undefined, (value) => {
          result = value;
          finished = true;
        });
        assert.ok(dialogs.length, 'unexpected dialog');
        dialogs.shift()(component);
        assert.ok(finished, 'dialog must complete via keyboard input');
        return result;
      },
    },
  });
  assert.equal(dialogs.length, 0, 'all expected dialogs opened');
  return JSON.parse(readFileSync(configPath, 'utf8'));
}

function modelRows(component) {
  return component.render(100).filter((line) => line.includes('/')).map((line) => line.trim());
}

for (const slot of ['primary', 'fallback']) {
  test(`${slot}: current model is first and Enter keeps it when changing thinking`, async () => {
    const current = `${slot}/shared/model`;
    const saved = await configure(slot, [
      (component) => {
        assert.equal(modelRows(component)[0], `→ ${current}`);
        assert.equal(modelRows(component).filter((line) => line.includes(current)).length, 1);
        component.handleInput(enter);
      },
      (component) => {
        component.handleInput(down);
        component.handleInput(enter);
      },
    ]);
    assert.deepEqual(saved, {
      ...config,
      [slot]: { ...config[slot], thinking: slot === 'primary' ? 'xhigh' : 'high' },
    });
  });

  test(`${slot}: thinking starts at the configured level`, async () => {
    const saved = await configure(slot, [
      (component) => {
        for (const char of slot) component.handleInput(char);
        component.handleInput(enter);
      },
      (component) => {
        assert.ok(component.render(100).some((line) => line.trim() === `→ ${config[slot].thinking}`));
        component.handleInput(enter);
      },
    ]);
    assert.deepEqual(saved, config);
  });
}

test('clearing search restores the current model first; other models stay selectable', async () => {
  const saved = await configure('primary', [
    (component) => {
      for (const char of 'first') component.handleInput(char);
      assert.deepEqual(modelRows(component), ['→ other/first']);
      for (const char of 'first') component.handleInput(backspace);
      assert.deepEqual(modelRows(component), [
        '→ primary/shared/model', 'other/first', 'fallback/shared/model',
      ]);
      component.handleInput(down);
      component.handleInput(enter);
    },
    (component) => component.handleInput(enter),
  ]);
  assert.deepEqual(saved.primary, { provider: 'other', model: 'first', thinking: 'high' });
  assert.deepEqual(saved.fallback, config.fallback);
});

test('unavailable configured model is not inserted into available models', async () => {
  const saved = await configure('primary', [
    (component) => {
      assert.deepEqual(modelRows(component), ['→ other/first']);
      component.handleInput(escape);
    },
  ], models.slice(0, 1));
  assert.deepEqual(saved, config);
});

test('empty available list and cancelled thinking leave configuration unchanged', async () => {
  assert.deepEqual(await configure('primary', [
    (component) => component.handleInput(escape),
  ], []), config);
  assert.deepEqual(await configure('fallback', [
    (component) => component.handleInput(enter),
    (component) => component.handleInput(escape),
  ]), config);
});

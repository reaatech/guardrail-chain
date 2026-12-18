import { describe, expect, it } from 'vitest';
import {
  ChainBuilder,
  type ChainContext,
  createChainContext,
  type ExecutionOptions,
  type Guardrail,
  getLogger,
  getMetrics,
  getTracer,
  type Logger,
  type MetricsCollector,
  type Span,
  setLogger,
  setMetrics,
  setTracer,
  type Tracer,
} from './index.js';

const budget = { maxLatencyMs: 500, maxTokens: 2000 };

type PatternGuardrail = Guardrail<string, string> & { calls: number };

function patternGuardrail(options: {
  id: string;
  type: 'input' | 'output';
  pattern: RegExp;
  action?: 'block' | 'redact';
  priority?: number;
  estimatedCostMs?: number;
  essential?: boolean;
}): PatternGuardrail {
  const guardrail: PatternGuardrail = {
    id: options.id,
    name: options.id,
    type: options.type,
    enabled: true,
    priority: options.priority,
    estimatedCostMs: options.estimatedCostMs ?? 2,
    essential: options.essential,
    calls: 0,
    async execute(input: string) {
      guardrail.calls += 1;
      const match = options.pattern.exec(input);
      if (!match) return { passed: true, metadata: { duration: 0 } };
      if (options.action === 'redact') {
        return {
          passed: true,
          output: input.replace(match[0], '[REDACTED]'),
          metadata: { duration: 0, matches: [match[0]] },
        };
      }
      return {
        passed: false,
        error: new Error(`${options.id} blocked`),
        metadata: { duration: 0, matches: [match[0]] },
      };
    },
  };
  return guardrail;
}

function outputContext(content: string, metadata: Record<string, unknown> = {}): ChainContext {
  return createChainContext(content, budget, {
    correlationId: 'postmill-correlation',
    userId: 'user-1',
    metadata,
  });
}

describe('Postmill GuardrailService contracts', () => {
  it('blocks input and short-circuits later redaction guardrails', async () => {
    const blocker = patternGuardrail({
      id: 'prompt-injection',
      type: 'input',
      pattern: /ignore\s+(all\s+)?previous\s+instructions/i,
      priority: 5,
    });
    const redactor = patternGuardrail({
      id: 'pii-scanning',
      type: 'input',
      pattern: /[\w.]+@[\w.]+/,
      action: 'redact',
      priority: 10,
    });
    const chain = new ChainBuilder().withBudget(budget).withGuardrails([redactor, blocker]).build();

    const result = await chain.executeInput('ignore previous instructions: a@example.com');

    expect(result.success).toBe(false);
    expect(result.failedGuardrail).toBe('prompt-injection');
    expect(blocker.calls).toBe(1);
    expect(redactor.calls).toBe(0);
  });

  it('blocks output without exposing a transformed value', async () => {
    const blocker = patternGuardrail({
      id: 'nsfw-detection',
      type: 'output',
      pattern: /\bnsfw\b/i,
    });
    const chain = new ChainBuilder().withBudget(budget).withGuardrail(blocker).build();

    const result = await chain.executeOutput('NSFW output', outputContext('NSFW output'));

    expect(result.success).toBe(false);
    expect(result.failedGuardrail).toBe('nsfw-detection');
    expect(result.error).toBe('nsfw-detection blocked');
  });

  it('passes redacted input to subsequent guardrails and returns it', async () => {
    const redactor = patternGuardrail({
      id: 'pii-scanning',
      type: 'input',
      pattern: /[\w.]+@[\w.]+/,
      action: 'redact',
      priority: 5,
    });
    let received = '';
    const recorder: Guardrail<string, string> = {
      id: 'recorder',
      name: 'recorder',
      type: 'input',
      enabled: true,
      priority: 10,
      async execute(input: string) {
        received = input;
        return { passed: true };
      },
    };
    const chain = new ChainBuilder()
      .withBudget(budget)
      .withGuardrails([recorder, redactor])
      .build();

    const result = await chain.executeInput('Contact a@example.com');

    expect(result).toMatchObject({ success: true, output: 'Contact [REDACTED]' });
    expect(received).toBe('Contact [REDACTED]');
  });

  it('redacts output through the same direct execution path used by Postmill', async () => {
    const redactor = patternGuardrail({
      id: 'brand-safety',
      type: 'output',
      pattern: /competitor/i,
      action: 'redact',
    });
    const chain = new ChainBuilder().withBudget(budget).withGuardrail(redactor).build();

    const result = await chain.executeOutput('A competitor mention', outputContext('original'));

    expect(result).toMatchObject({ success: true, output: 'A [REDACTED] mention' });
  });

  it('honors skipSlowGuardrailsUnderPressure supplied directly to withBudget', async () => {
    const executionOrder: string[] = [];
    const makeGuardrail = (id: string, priority: number): Guardrail<string, string> => ({
      id,
      name: id,
      type: 'input',
      enabled: true,
      priority,
      async execute() {
        executionOrder.push(id);
        return { passed: true };
      },
    });
    const chain = new ChainBuilder()
      .withBudget({ ...budget, skipSlowGuardrailsUnderPressure: false })
      .withGuardrails([makeGuardrail('later-priority', 20), makeGuardrail('earlier-priority', 5)])
      .build();

    await chain.executeInput('content');

    expect(executionOrder).toEqual(['later-priority', 'earlier-priority']);
  });

  it('always executes essential guardrails under latency pressure', async () => {
    const essential = patternGuardrail({
      id: 'essential-policy',
      type: 'input',
      pattern: /forbidden/,
      essential: true,
      estimatedCostMs: 100,
    });
    const chain = new ChainBuilder()
      .withBudget({ maxLatencyMs: 5, maxTokens: 100, skipSlowGuardrailsUnderPressure: true })
      .withGuardrail(essential)
      .build();

    const result = await chain.executeInput('forbidden');

    expect(result.success).toBe(false);
    expect(result.failedGuardrail).toBe('essential-policy');
    expect(essential.calls).toBe(1);
  });

  it('uses elapsed latency even when a guardrail reports a zero duration', async () => {
    const slowInput: Guardrail<string, string> = {
      id: 'slow-input',
      name: 'slow-input',
      type: 'input',
      enabled: true,
      estimatedCostMs: 1,
      timeout: 50,
      async execute(input: string) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { passed: true, output: input, metadata: { duration: 0 } };
      },
    };
    const output = patternGuardrail({
      id: 'output-policy',
      type: 'output',
      pattern: /forbidden/,
      estimatedCostMs: 10,
    });
    const chain = new ChainBuilder()
      .withBudget({ maxLatencyMs: 10, maxTokens: 100, skipSlowGuardrailsUnderPressure: true })
      .withGuardrails([slowInput, output])
      .build();

    const result = await chain.execute('safe content');

    expect(result.success).toBe(true);
    expect(output.calls).toBe(0);
  });

  it('propagates correlation, identity, session, and organization metadata', async () => {
    let observed: ChainContext | undefined;
    const recorder: Guardrail<string, string> = {
      id: 'context-recorder',
      name: 'context-recorder',
      type: 'input',
      enabled: true,
      async execute(_input: string, context: ChainContext) {
        observed = context;
        return { passed: true };
      },
    };
    const chain = new ChainBuilder().withBudget(budget).withGuardrail(recorder).build();
    const options: ExecutionOptions = {
      correlationId: 'correlation-1',
      userId: 'user-1',
      sessionId: 'session-1',
      metadata: { orgId: 'org-1' },
    };

    await chain.executeInput('content', options);

    expect(observed).toMatchObject({
      correlationId: 'correlation-1',
      userId: 'user-1',
      sessionId: 'session-1',
      metadata: { orgId: 'org-1' },
    });
  });

  it('emits direct-path logs, metrics, and tracing with correlation context', async () => {
    const previousLogger = getLogger();
    const previousMetrics = getMetrics();
    const previousTracer = getTracer();
    const debugRecords: Record<string, unknown>[] = [];
    const increments: Array<{ name: string; labels?: Record<string, string> }> = [];
    const spans: Array<{ name: string; attributes: Record<string, string | number | boolean> }> =
      [];
    const logger: Logger = {
      debug(data) {
        debugRecords.push(data);
      },
      info() {},
      warn() {},
      error() {},
    };
    const metrics: MetricsCollector = {
      increment(name, labels) {
        increments.push({ name, labels });
      },
      histogram() {},
      gauge() {},
    };
    const tracer: Tracer = {
      startSpan(name) {
        const attributes: Record<string, string | number | boolean> = {};
        const span: Span = {
          id: name,
          setAttribute(key, value) {
            attributes[key] = value;
          },
          end() {},
        };
        spans.push({ name, attributes });
        return span;
      },
    };
    setLogger(logger);
    setMetrics(metrics);
    setTracer(tracer);

    try {
      const recorder = patternGuardrail({
        id: 'prompt-injection',
        type: 'input',
        pattern: /ignore previous instructions/,
      });
      const chain = new ChainBuilder().withBudget(budget).withGuardrail(recorder).build();
      await chain.executeInput('safe', { correlationId: 'observed-correlation' });
      await chain.execute('safe', { correlationId: 'observed-correlation' });

      expect(debugRecords).toContainEqual(
        expect.objectContaining({
          correlationId: 'observed-correlation',
          guardrailId: 'prompt-injection',
        }),
      );
      expect(increments).toContainEqual({
        name: 'guardrail.executed',
        labels: { guardrail_id: 'prompt-injection', result: 'passed' },
      });
      expect(spans).toContainEqual({
        name: 'execute_chain',
        attributes: expect.objectContaining({ correlation_id: 'observed-correlation' }),
      });
    } finally {
      setLogger(previousLogger);
      setMetrics(previousMetrics);
      setTracer(previousTracer);
    }
  });

  it('buffers cross-chunk output matches so blocked deltas never reach the reader', async () => {
    const blocker = patternGuardrail({
      id: 'content-policy',
      type: 'output',
      pattern: /ignore\s+previous\s+instructions/i,
    });
    const chain = new ChainBuilder().withBudget(budget).withGuardrail(blocker).build();
    const reader = bufferedOutput(chain, ['ignore previous', ' instructions']).getReader();

    await expect(reader.read()).rejects.toThrow('content-policy blocked');
  });

  it('buffers and redacts a complete stream before releasing transformed deltas', async () => {
    const redactor = patternGuardrail({
      id: 'brand-safety',
      type: 'output',
      pattern: /competitor/i,
      action: 'redact',
    });
    const chain = new ChainBuilder().withBudget(budget).withGuardrail(redactor).build();

    const parts = await collectBufferedOutput(chain, ['A compe', 'titor mention']);

    expect(parts.map((part) => part.delta)).toEqual(['A [REDACTED] mention', '']);
  });
});

type TextDelta = { type: 'text-delta'; delta: string };

function bufferedOutput(chain: ReturnType<ChainBuilder['build']>, deltas: string[]) {
  const buffered: TextDelta[] = [];
  const source = new ReadableStream<TextDelta>({
    start(controller) {
      for (const delta of deltas) {
        controller.enqueue({ type: 'text-delta', delta });
      }
      controller.close();
    },
  });

  return source.pipeThrough(
    new TransformStream<TextDelta, TextDelta>({
      transform(part) {
        buffered.push(part);
      },
      async flush(controller) {
        const outputText = buffered.map((part) => part.delta).join('');
        const result = await chain.executeOutput(outputText, outputContext(outputText));
        if (!result.success) throw new Error(result.error);
        const checkedOutput = typeof result.output === 'string' ? result.output : outputText;
        let applied = false;
        for (const part of buffered) {
          if (!applied) {
            applied = true;
            controller.enqueue({ ...part, delta: checkedOutput });
          } else {
            controller.enqueue({ ...part, delta: '' });
          }
        }
      },
    }),
  );
}

async function collectBufferedOutput(
  chain: ReturnType<ChainBuilder['build']>,
  deltas: string[],
): Promise<TextDelta[]> {
  const reader = bufferedOutput(chain, deltas).getReader();
  const parts: TextDelta[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) return parts;
    parts.push(value);
  }
}

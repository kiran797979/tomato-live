import type { Env } from '../../config/env.js';
import { OPENROUTER_TOOL_DEFINITIONS } from './tools.js';

export interface OpenRouterToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface OpenRouterChatResult {
  ok: true;
  modelUsed: string;
  toolCalls: OpenRouterToolCall[];
}

export interface OpenRouterChatFailure {
  ok: false;
  reason: string;
}

export type FetchLike = typeof fetch;

export function isFreeOpenRouterModel(model: string): boolean {
  const normalized = model.trim();
  return normalized === 'openrouter/free' || normalized.endsWith(':free');
}

/**
 * Best-effort redaction for common PII/secrets a user might paste into a support question
 * before forwarding the text to an external AI provider.
 */
export function redactUserQuestionPii(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED_TOKEN]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]')
    .replace(/\b(?:\+?\d[\d\s\-().]{7,}\d)\b/g, '[REDACTED_NUMBER]');
}

export class OpenRouterClient {
  private readonly env: Env;
  private readonly fetchFn: FetchLike;
  private consecutiveFailures = 0;
  private circuitOpenUntilMs = 0;

  constructor(env: Env, fetchFn: FetchLike = fetch) {
    this.env = env;
    this.fetchFn = fetchFn;
  }

  public async requestToolSelection(params: {
    orderId: string;
    question: string;
  }): Promise<OpenRouterChatResult | OpenRouterChatFailure> {
    if (!this.env.OPENROUTER_API_KEY) {
      return { ok: false, reason: 'OPENROUTER_API_KEY not configured' };
    }

    const now = Date.now();
    if (now < this.circuitOpenUntilMs) {
      return { ok: false, reason: 'OpenRouter circuit breaker open' };
    }

    const candidateModels = [this.env.AI_MODEL, this.env.AI_FALLBACK_MODEL].filter((m, idx, arr) => {
      return Boolean(m) && isFreeOpenRouterModel(m) && arr.indexOf(m) === idx;
    });

    if (candidateModels.length === 0) {
      return { ok: false, reason: 'No free AI model configured' };
    }

    let lastReason = 'Unknown provider error';

    for (const model of candidateModels) {
      // Allow at most 1 retry on transient 5xx; never retry 429 to protect free-tier quota
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await this.callModelOnce(model, params.orderId, params.question);
        if (res.ok) {
          this.consecutiveFailures = 0;
          return res;
        }

        lastReason = res.reason;
        if (!res.retryable) {
          break;
        }
      }
    }

    this.consecutiveFailures++;
    if (this.consecutiveFailures >= 3) {
      this.circuitOpenUntilMs = Date.now() + 30_000;
    }

    return { ok: false, reason: lastReason };
  }

  private async callModelOnce(
    model: string,
    orderId: string,
    question: string,
  ): Promise<OpenRouterChatResult | { ok: false; reason: string; retryable: boolean }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.env.AI_TIMEOUT_MS);

    try {
      const response = await this.fetchFn(`${this.env.OPENROUTER_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.env.OPENROUTER_API_KEY}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: 1024,
          provider: {
            require_parameters: true,
          },
          tools: OPENROUTER_TOOL_DEFINITIONS,
          tool_choice: 'required',
          messages: [
            {
              role: 'system',
              content:
                'You are a food delivery support tool router. You MUST respond by calling at least one of the provided read-only tools with the exact authorized order_id. Do not write plain-text answers. Never invent facts or access any other order_id.',
            },
            {
              role: 'user',
              content: `Authorized order_id: ${orderId}\nCustomer question: ${redactUserQuestionPii(question)}`,
            },
          ],
        }),
      });

      const httpStatus = response.status;

      if (httpStatus === 429) {
        this.logDiagnostic(model, httpStatus, null, false);
        return { ok: false, reason: 'OpenRouter rate limited (429)', retryable: false };
      }

      if (httpStatus >= 500) {
        this.logDiagnostic(model, httpStatus, null, false);
        return { ok: false, reason: `OpenRouter server error (${httpStatus})`, retryable: true };
      }

      if (!response.ok) {
        this.logDiagnostic(model, httpStatus, null, false);
        return { ok: false, reason: `OpenRouter HTTP ${httpStatus}`, retryable: false };
      }

      const json = (await response.json()) as {
        choices?: Array<{
          finish_reason?: string | null;
          message?: {
            tool_calls?: OpenRouterToolCall[];
          };
        }>;
      };

      const choice = json.choices?.[0];
      const finishReason = choice?.finish_reason ?? null;
      const toolCalls = choice?.message?.tool_calls;
      const hasToolCalls = Array.isArray(toolCalls) && toolCalls.length > 0;

      this.logDiagnostic(model, httpStatus, finishReason, hasToolCalls);

      if (!hasToolCalls) {
        return { ok: false, reason: 'Invalid or non-tool-call response', retryable: false };
      }

      return {
        ok: true,
        modelUsed: model,
        toolCalls,
      };
    } catch (err) {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      this.logDiagnostic(model, null, isAbort ? 'timeout' : 'network_error', false);
      return {
        ok: false,
        reason: isAbort ? 'OpenRouter request timed out' : 'OpenRouter network error',
        retryable: false,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Logs minimal non-sensitive provider diagnostics without API keys, prompts, or model reasoning.
   */
  private logDiagnostic(
    model: string,
    httpStatus: number | null,
    finishReason: string | null,
    hasToolCalls: boolean,
  ): void {
    if (this.env.NODE_ENV === 'test' && process.env.OPENROUTER_DEBUG !== '1') {
      return;
    }
    console.info(
      JSON.stringify({
        event: 'openrouter_tool_selection',
        model,
        http_status: httpStatus,
        finish_reason: finishReason,
        has_tool_calls: hasToolCalls,
      }),
    );
  }
}

import { describe, it, expect } from 'vitest';
import { isFreeOpenRouterModel, redactUserQuestionPii } from '../../src/modules/support/openrouter.js';

describe('Support privacy & free-model guards', () => {
  it('accepts free OpenRouter model IDs including ~z-ai/glm-latest:free and rejects paid models', () => {
    expect(isFreeOpenRouterModel('~z-ai/glm-latest:free')).toBe(true);
    expect(isFreeOpenRouterModel('z-ai/glm-latest:free')).toBe(true);
    expect(isFreeOpenRouterModel('openrouter/free')).toBe(true);
    expect(isFreeOpenRouterModel('openai/gpt-4o')).toBe(false);
    expect(isFreeOpenRouterModel('anthropic/claude-3.5-sonnet')).toBe(false);
  });

  it('redacts emails, phone numbers, and bearer/JWT tokens from user questions', () => {
    const raw =
      'Where is my order? Email me at alice@example.com or call +91 98765 43210. Token: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456';
    const sanitized = redactUserQuestionPii(raw);

    expect(sanitized).not.toContain('alice@example.com');
    expect(sanitized).not.toContain('98765 43210');
    expect(sanitized).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(sanitized).toContain('[REDACTED_EMAIL]');
    expect(sanitized).toContain('[REDACTED_NUMBER]');
    expect(sanitized).toContain('Bearer [REDACTED]');
    expect(sanitized).toContain('Where is my order?');
  });
});

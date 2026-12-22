import { describe, it, expect } from 'vitest';

import { formatSystemBannerModelLine, modelPrimaryLabel } from './systemBannerModel.js';

describe('systemBannerModel', () => {
  it.each([
    ['grok-4.7', 'Grok 4.7'],
    ['grok-4.7-high', 'Grok 4.7'],
    ['grok-4.7-build-fast', 'Grok 4.7 Fast'],
    ['grok-4.7-high-fast', 'Grok 4.7 Fast'],
  ])('labels %s consistently with the picker', (id, label) => {
    expect(modelPrimaryLabel(id)).toBe(label);
  });

  it.each([
    ['gpt-6-sol', 'GPT-6 Sol'],
    ['gpt-6-luna', 'GPT-6 Luna'],
  ])('labels %s in session banners', (id, label) => {
    expect(modelPrimaryLabel(id)).toBe(label);
  });

  it('maps gpt-5.5 to GPT-5.5', () => {
    expect(modelPrimaryLabel('gpt-5.5')).toBe('GPT-5.5');
  });

  it('maps gpt-5.6 to GPT-5.6', () => {
    expect(modelPrimaryLabel('gpt-5.6')).toBe('GPT-5.6');
  });

  it('labels the tiered gpt-5.6 family instead of title-casing the id', () => {
    expect(modelPrimaryLabel('gpt-5.6-sol')).toBe('GPT-5.6 Sol');
    expect(modelPrimaryLabel('gpt-5.6-terra')).toBe('GPT-5.6 Terra');
    expect(modelPrimaryLabel('gpt-5.6-luna')).toBe('GPT-5.6 Luna');
  });

  it('labels Opus 5.6 in session banners', () => {
    expect(modelPrimaryLabel('claude-opus-5-6')).toBe('Opus 5.6');
  });

  it('keeps the superseded 5.5 labels for historical sessions', () => {
    expect(modelPrimaryLabel('claude-opus-5-5')).toBe('Opus 5.5');
    expect(modelPrimaryLabel('claude-sonnet-5-5')).toBe('Sonnet 5.5');
  });

  it('maps claude-opus-5 to Opus 5', () => {
    expect(modelPrimaryLabel('claude-opus-5')).toBe('Opus 5');
  });

  it('maps claude-opus-4-8 to Opus 4.8', () => {
    expect(modelPrimaryLabel('claude-opus-4-8')).toBe('Opus 4.8');
  });

  it('maps claude-fable-5-2 to Fable 5.2 and keeps older Fable ids as historical', () => {
    expect(modelPrimaryLabel('claude-fable-5-2')).toBe('Fable 5.2');
    expect(modelPrimaryLabel('claude-fable-5-1')).toBe('Fable 5.1');
    expect(modelPrimaryLabel('claude-fable-5')).toBe('Fable 5');
  });

  it('maps claude-sonnet-5-6 to Sonnet 5.6 and keeps older Sonnet ids as historical', () => {
    expect(modelPrimaryLabel('claude-sonnet-5-6')).toBe('Sonnet 5.6');
    expect(modelPrimaryLabel('claude-sonnet-5')).toBe('Sonnet 5');
    expect(modelPrimaryLabel('claude-sonnet-4-6')).toBe('Sonnet 4.6');
  });

  it('prefers stream model and renders Opus 4.8 in banner', () => {
    expect(
      formatSystemBannerModelLine({
        streamModel: 'claude-opus-4-8',
        sessionModel: 'claude-sonnet-4-6',
        sessionEngine: 'claude-code',
      }),
    ).toBe('Opus 4.8');
  });
});

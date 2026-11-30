import { describe, expect, it } from 'vitest';
import type { FeatureEntry } from '@shared/utils/featureMap';
import {
  featureCasesForSelection,
  featureMapSaveError,
  formatFeatureMapError,
} from './featureMapUi';

const feature = (id: string, extra: Partial<FeatureEntry> = {}): FeatureEntry => ({
  id,
  name: id,
  aliases: [],
  description: null,
  route: null,
  steps: [],
  proof: [],
  paths: [],
  ...extra,
});

describe('featureMapSaveError', () => {
  it('reads line and path from a feature_map_invalid body', () => {
    const err = Object.assign(new Error('400: bad'), {
      body: {
        error: 'feature_map_invalid',
        message: 'steps must be a list',
        line: 7,
        path: 'features.0.steps',
      },
    });
    expect(featureMapSaveError(err)).toEqual({
      message: 'steps must be a list',
      line: 7,
      path: 'features.0.steps',
    });
  });

  it('ignores other failures', () => {
    expect(
      featureMapSaveError(Object.assign(new Error('403'), { body: { error: 'forbidden' } })),
    ).toBeNull();
    expect(featureMapSaveError(new Error('offline'))).toBeNull();
  });
});

describe('formatFeatureMapError', () => {
  it('appends whatever location is known', () => {
    expect(formatFeatureMapError({ message: 'Bad', line: 3, path: 'features.1' })).toBe(
      'Bad (line 3, at features.1)',
    );
    expect(formatFeatureMapError({ message: 'Bad', line: null, path: null })).toBe('Bad');
  });
});

describe('featureCasesForSelection', () => {
  it('keeps feature map order regardless of selection order', () => {
    const features = [
      feature('a', { name: 'A', route: '/a', steps: ['Click'], proof: ['Seen'] }),
      feature('b'),
      feature('c', { name: 'C' }),
    ];
    expect(featureCasesForSelection(features, new Set(['c', 'a']))).toEqual([
      { title: 'A', steps: '1. Open /a\n2. Click', expected: '- Seen' },
      { title: 'C', steps: '', expected: '' },
    ]);
  });
});

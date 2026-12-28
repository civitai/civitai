import { describe, expect, it } from 'vitest';
import {
  filterFileTypeByExtension,
  inferComponentFileType,
  inferFileType,
} from '~/utils/file-display-helpers';

describe('model file type detection ignores extension case', () => {
  it.each(['x.safetensors', 'x.Safetensors', 'x.CKPT', 'x.GGUF'])(
    'infers %s as a Model',
    (name) => {
      expect(inferFileType(name, 'Checkpoint')).toBe('Model');
    }
  );

  it('infers an uppercase config as Config', () => {
    expect(inferFileType('settings.YAML', 'Checkpoint')).toBe('Config');
  });

  it('types an uppercase zip as an Archive component', () => {
    expect(inferComponentFileType('data.ZIP', ['Archive', 'Other'])).toBe('Archive');
  });

  it('limits an uppercase config to config types', () => {
    expect(filterFileTypeByExtension('Model', 'settings.YAML')).toBe(false);
  });
});

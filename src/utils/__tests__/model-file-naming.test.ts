import { describe, expect, it } from 'vitest';

import { ModelType } from '~/shared/utils/prisma/enums';
import {
  servedModelFileName,
  editorFileName,
  GENERIC_FILE_BASENAMES,
  isGenericFileName,
  MAX_OVERRIDE_NAME_BYTES,
  sanitizeOverrideName,
  resolveModelFileName,
} from '~/utils/model-file-naming';

const jobIdName = 'X40F7C8WA9TN0XW80MTTCT2TT0.safetensors';

const checkpoint = { name: 'Realistic Vision', type: ModelType.Checkpoint };
const lora = { name: 'BB Bunny', type: ModelType.LORA };

describe('resolveModelFileName', () => {
  describe('a non-LoRA file with a name of its own', () => {
    // A multi-component checkpoint: the page lists the uploaded names, and workflow tools such as
    // ComfyUI look files up by those names. Renaming them on download broke those workflows.
    const model = { name: 'MOSS Image', type: ModelType.Checkpoint };
    const version = { name: 'SFT' };
    const textEncoder = {
      id: 11,
      name: 'qwen3.5_9b_w4a8_gptq.safetensors',
      type: 'Text Encoder',
      metadata: { fp: 'fp16', quantType: 'int4' },
    };
    const textEncoderBf16 = {
      id: 12,
      name: 'qwen3.5_9b_bf16.safetensors',
      type: 'Text Encoder',
      metadata: { fp: 'bf16' },
    };
    const transformer = {
      id: 13,
      name: 'moss_image_sft_bf16.safetensors',
      type: 'Model',
      metadata: { fp: 'bf16' },
    };
    const versionFiles = [textEncoder, textEncoderBf16, transformer];
    const nameOf = (file: (typeof versionFiles)[number]) =>
      resolveModelFileName({ model, modelVersion: version, file, versionFiles });

    it('keeps the uploaded name of a Text Encoder file', () => {
      expect(nameOf(textEncoder)).toBe('qwen3.5_9b_w4a8_gptq.safetensors');
      expect(nameOf(textEncoderBf16)).toBe('qwen3.5_9b_bf16.safetensors');
    });

    it('keeps the uploaded name of the checkpoint file itself', () => {
      expect(nameOf(transformer)).toBe('moss_image_sft_bf16.safetensors');
    });
  });

  describe('variants on one version', () => {
    // Two download-picker variants uploaded under one generic name: same type, same fp,
    // distinguished only by metadata.size. Both used to resolve to one name, so downloading both
    // left the user with a single file.
    const version = { name: 'V5.1 Hyper (VAE)' };
    const full = {
      id: 1,
      name: 'model.safetensors',
      type: 'Model',
      metadata: { size: 'full', fp: 'fp16' },
    };
    const pruned = {
      id: 2,
      name: 'model.safetensors',
      type: 'Model',
      metadata: { size: 'pruned', fp: 'fp16' },
    };
    const versionFiles = [full, pruned];

    it('gives each variant its own name', () => {
      const fullName = resolveModelFileName({
        model: checkpoint,
        modelVersion: version,
        file: full,
        versionFiles,
      });
      const prunedName = resolveModelFileName({
        model: checkpoint,
        modelVersion: version,
        file: pruned,
        versionFiles,
      });

      expect(fullName).not.toBe(prunedName);
      expect(fullName).toBe('realisticVision_v51HyperVAE_full_fp16.safetensors');
      expect(prunedName).toBe('realisticVision_v51HyperVAE_pruned_fp16.safetensors');
    });

    it('leaves a lone generic file unsuffixed', () => {
      expect(
        resolveModelFileName({
          model: checkpoint,
          modelVersion: version,
          file: full,
          versionFiles: [full],
        })
      ).toBe('realisticVision_v51HyperVAE.safetensors');
    });

    it('falls back to the file id when the metadata cannot tell twins apart', () => {
      const twinA = { id: 7, name: 'a.safetensors', type: 'Model', metadata: { size: 'full' } };
      const twinB = { id: 8, name: 'a.safetensors', type: 'Model', metadata: { size: 'full' } };

      const a = resolveModelFileName({
        model: checkpoint,
        modelVersion: version,
        file: twinA,
        versionFiles: [twinA, twinB],
      });
      const b = resolveModelFileName({
        model: checkpoint,
        modelVersion: version,
        file: twinB,
        versionFiles: [twinA, twinB],
      });

      expect(a).not.toBe(b);
      expect(a).toContain('_7.');
      expect(b).toContain('_8.');
    });

    it('keeps a distinctive uploaded name when the caller cannot see the siblings', () => {
      const file = { id: 3, name: 'my_checkpoint_v2.safetensors', type: 'Model' };
      expect(resolveModelFileName({ model: checkpoint, modelVersion: version, file })).toBe(
        'my_checkpoint_v2.safetensors'
      );
    });

    it('returns the bare name when the caller cannot see the siblings', () => {
      expect(resolveModelFileName({ model: checkpoint, modelVersion: version, file: full })).toBe(
        'realisticVision_v51HyperVAE.safetensors'
      );
    });
  });

  describe('two files uploaded under one name', () => {
    const version = { name: 'V1' };
    const a = { id: 1, name: 'shared.safetensors', type: 'Model', metadata: { fp: 'fp16' } };
    const b = { id: 2, name: 'Shared.safetensors', type: 'Model', metadata: { fp: 'fp8' } };
    const other = { id: 3, name: 'distinct_name.safetensors', type: 'Model', metadata: {} };
    const versionFiles = [a, b, other];
    const nameOf = (file: (typeof versionFiles)[number]) =>
      resolveModelFileName({ model: checkpoint, modelVersion: version, file, versionFiles });

    it('gives the colliding files distinct scheme names, ignoring case', () => {
      // Case-insensitive because Windows and macOS file systems are: `Shared` overwrites `shared`.
      expect(nameOf(a)).toBe('realisticVision_v1_fp16.safetensors');
      expect(nameOf(b)).toBe('realisticVision_v1_fp8.safetensors');
    });

    it('leaves the sibling that does not collide alone', () => {
      expect(nameOf(other)).toBe('distinct_name.safetensors');
    });

    it('does not hand a colliding file a name a sibling holds in another case', () => {
      // The sibling keeps its upload; its own scheme name would be `_txt`, so only its kept name
      // can collide with the Model twin's scheme name.
      const sibling = { id: 4, name: 'RealisticVision_V1.safetensors', type: 'Text Encoder' };
      const twinA = { id: 5, name: 'shared.safetensors', type: 'Model', metadata: {} };
      const twinB = { id: 6, name: 'shared.safetensors', type: 'VAE', metadata: {} };
      const files = [sibling, twinA, twinB];
      const names = files.map((file) =>
        resolveModelFileName({
          model: checkpoint,
          modelVersion: version,
          file,
          versionFiles: files,
        })
      );

      expect(names).toEqual([
        'RealisticVision_V1.safetensors',
        'realisticVision_v1_5.safetensors',
        'shared.safetensors',
      ]);
    });

    it('separates a file from a sibling whose creator-set name equals its upload', () => {
      const uploaded = { id: 4, name: 'custom.safetensors', type: 'Model', metadata: {} };
      const renamed = {
        id: 5,
        name: 'other.safetensors',
        overrideName: 'custom.safetensors',
        type: 'Model',
        metadata: {},
      };
      const files = [uploaded, renamed];
      const names = files.map((file) =>
        resolveModelFileName({
          model: checkpoint,
          modelVersion: version,
          file,
          versionFiles: files,
        })
      );

      expect(names).toEqual(['realisticVision_v1.safetensors', 'custom.safetensors']);
    });

    it('does not mistake an id-less copy for a sibling with a creator-set name', () => {
      const renamed = {
        name: 'model.safetensors',
        overrideName: 'custom.safetensors',
        type: 'Model',
        metadata: {},
      };
      const plain = { name: 'model.safetensors', type: 'Model', metadata: {} };

      expect(
        resolveModelFileName({
          model: checkpoint,
          modelVersion: version,
          file: { ...plain },
          versionFiles: [renamed, plain],
        })
      ).toBe('realisticVision_v1.safetensors');
    });

    it('keeps two collision groups apart when both fall back to the scheme', () => {
      const files = [
        { id: 1, name: 'a.safetensors', type: 'Model', metadata: {} },
        { id: 2, name: 'a.safetensors', type: 'VAE', metadata: {} },
        { id: 3, name: 'b.safetensors', type: 'Model', metadata: {} },
        { id: 4, name: 'b.safetensors', type: 'VAE', metadata: {} },
      ];
      const names = files.map((file) =>
        resolveModelFileName({
          model: checkpoint,
          modelVersion: version,
          file,
          versionFiles: files,
        })
      );

      expect(names).toEqual([
        'realisticVision_v1_1.safetensors',
        'a.safetensors',
        'realisticVision_v1_3.safetensors',
        'b.safetensors',
      ]);
    });

    it('does not hand out an id-suffixed name another file was uploaded under', () => {
      const files = [
        { id: 1, name: 'cool.safetensors', type: 'Model', metadata: {} },
        { id: 2, name: 'cool.safetensors', type: 'Model', metadata: {} },
        { id: 3, name: 'realisticVision_v1_1.safetensors', type: 'Model', metadata: {} },
      ];
      const names = files.map((file) =>
        resolveModelFileName({
          model: checkpoint,
          modelVersion: version,
          file,
          versionFiles: files,
        })
      );

      expect(new Set(names.map((name) => name.toLowerCase())).size).toBe(3);
      expect(names[2]).toBe('realisticVision_v1_1.safetensors');
    });

    it('recognises a copy of a file that has no id yet', () => {
      const fp16 = { name: 'model.safetensors', type: 'Model', metadata: { fp: 'fp16' } };
      const fp32 = { name: 'model.safetensors', type: 'Model', metadata: { fp: 'fp32' } };
      const versionFiles = [fp16, fp32];

      expect(
        resolveModelFileName({
          model: checkpoint,
          modelVersion: version,
          file: { ...fp16 },
          versionFiles,
        })
      ).toBe('realisticVision_v1_fp16.safetensors');
    });

    it('separates variants that have no id yet', () => {
      const fp16 = { name: 'model.safetensors', type: 'Model', metadata: { fp: 'fp16' } };
      const fp8 = { name: 'model.safetensors', type: 'Model', metadata: { fp: 'fp8' } };
      const files = [fp16, fp8];
      const names = files.map((file) =>
        resolveModelFileName({
          model: checkpoint,
          modelVersion: version,
          file,
          versionFiles: files,
        })
      );

      expect(names).toEqual([
        'realisticVision_v1_fp16.safetensors',
        'realisticVision_v1_fp8.safetensors',
      ]);
    });

    it('recognises the file when the caller passes a copy of its sibling entry', () => {
      // The API handlers destructure each file before naming it, so `file` is never the same object
      // as its entry in `versionFiles`.
      expect(nameOf({ ...a })).toBe('realisticVision_v1_fp16.safetensors');
    });

    it('does not hand a colliding file the scheme name a generic sibling already has', () => {
      const generic = { id: 4, name: 'model.safetensors', type: 'Model', metadata: {} };
      const twinA = { id: 5, name: 'shared.safetensors', type: 'Model', metadata: {} };
      const twinB = { id: 6, name: 'shared.safetensors', type: 'VAE', metadata: {} };
      const files = [generic, twinA, twinB];
      const names = files.map((file) =>
        resolveModelFileName({
          model: checkpoint,
          modelVersion: version,
          file,
          versionFiles: files,
        })
      );

      expect(names).toEqual([
        'realisticVision_v1.safetensors',
        'realisticVision_v1_5.safetensors',
        'shared.safetensors',
      ]);
    });
  });

  describe('a generic uploaded name', () => {
    const model = { name: 'MOSS Image', type: ModelType.Checkpoint };
    const version = { name: 'SFT' };
    const nameFor = (name: string, type = 'Model') => {
      const file = { id: 1, name, type };
      return resolveModelFileName({ model, modelVersion: version, file, versionFiles: [file] });
    };

    // One case per pattern family. A name in any of them says nothing about the model, so the file
    // is named after the model instead.
    it.each([
      ['word', 'diffusion_pytorch_model.safetensors'],
      ['word with an fp16 tag', 'diffusion_pytorch_model.fp16.safetensors'],
      ['word with an fp32 tag', 'model.fp32.safetensors'],
      ['word with a bf16 tag', 'transformer.bf16.safetensors'],
      ['word with an fp8 tag', 'unet.fp8.safetensors'],
      ['shard', 'model-00001-of-00003.safetensors'],
      ['ULID (training job id)', jobIdName],
      ['UUID', '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b.safetensors'],
      ['hex hash', 'a1b2c3d4e5f60718293a4b5c.safetensors'],
      ['digits', '123456.safetensors'],
    ])('uses the scheme for a %s', (_family, name) => {
      expect(nameFor(name)).toBe('mossImage_sft.safetensors');
    });

    it('treats every listed basename as generic, in any case and with any extension', () => {
      for (const basename of GENERIC_FILE_BASENAMES) {
        expect(isGenericFileName(`${basename}.safetensors`), basename).toBe(true);
        expect(isGenericFileName(`${basename.toUpperCase()}.ckpt`), basename).toBe(true);
      }
    });

    it('does not treat a name that merely contains a generic word as generic', () => {
      expect(isGenericFileName('my_model.safetensors')).toBe(false);
      expect(isGenericFileName('vae_ft_mse.safetensors')).toBe(false);
      expect(isGenericFileName('qwen3.5_9b_w4a8_gptq.safetensors')).toBe(false);
    });

    it('keeps the _txt suffix for a generic Text Encoder', () => {
      expect(nameFor('model.safetensors', 'Text Encoder')).toBe('mossImage_sft_txt.safetensors');
    });
  });

  describe('deliberate exceptions to keeping the uploaded name', () => {
    // If you are about to fold these into the general rule: each was a decision, not an oversight.
    it('names a Textual Inversion after its trained word, which A1111 uses as the prompt token', () => {
      const file = { id: 1, name: 'my_embedding_v3.pt', type: 'Model' };
      expect(
        resolveModelFileName({
          model: { name: 'Sad Clown', type: ModelType.TextualInversion },
          modelVersion: { name: 'V1', trainedWords: ['sadclown'] },
          file,
          versionFiles: [file],
        })
      ).toBe('sadclown.pt');
    });

    it('keeps the scheme for training data, which no workflow tool loads by name', () => {
      const file = { id: 1, name: 'my_dataset_final.zip', type: 'Training Data' };
      expect(
        resolveModelFileName({
          model: checkpoint,
          modelVersion: { name: 'V1' },
          file,
          versionFiles: [file],
        })
      ).toBe('realisticVision_v1_trainingData.zip');
    });
  });

  describe('a collision across file types', () => {
    const version = { name: 'V1' };
    const modelFile = { id: 1, name: 'shared.safetensors', type: 'Model', metadata: {} };
    const vaeFile = { id: 2, name: 'shared.safetensors', type: 'VAE', metadata: {} };
    const allFiles = [modelFile, vaeFile];

    it('separates a Model and a VAE uploaded under the same name', () => {
      const modelName = resolveModelFileName({
        model: checkpoint,
        modelVersion: version,
        file: modelFile,
        versionFiles: allFiles,
      });
      const vaeName = resolveModelFileName({
        model: checkpoint,
        modelVersion: version,
        file: vaeFile,
        versionFiles: allFiles,
      });
      expect(modelName).toBe('realisticVision_v1.safetensors');
      expect(vaeName).toBe('shared.safetensors');
    });
  });

  describe('LoRA files', () => {
    const version = { name: 'V1' };

    it('keeps the name its creator uploaded', () => {
      // Creators encode the base model, the variant or the character in that filename, and
      // `<model>_<version>` carries none of it. Measured before this was left alone: computing it
      // instead collapsed three separate models in one series onto a single name.
      const file = { id: 1, name: 'AshleyGraves_Krea2_byKonan.safetensors', type: 'Model' };
      expect(
        resolveModelFileName({ model: lora, modelVersion: version, file, versionFiles: [file] })
      ).toBe('AshleyGraves_Krea2_byKonan.safetensors');
    });

    it('keeps even a generic uploaded name, as before', () => {
      const file = { id: 1, name: 'pytorch_lora_weights.safetensors', type: 'Model' };
      expect(
        resolveModelFileName({ model: lora, modelVersion: version, file, versionFiles: [file] })
      ).toBe('pytorch_lora_weights.safetensors');
    });

    describe('a trainer publish that was never named', () => {
      // The stored name is the orchestrator blob id: unreadable, and identical in shape for every
      // trained LoRA, so the download falls back to `<model>_<version>`.
      it.each([
        ['with the key token', 'X40F7C8WA9TN0XW80MTTCT2TT0.aB3dE6gH.safetensors'],
        ['before the key token existed', jobIdName],
      ])('gets a readable default %s', (_label, name) => {
        const file = { id: 1, name, type: 'Model' };
        expect(
          resolveModelFileName({ model: lora, modelVersion: version, file, versionFiles: [file] })
        ).toBe('bbBunny_v1.safetensors');
      });

      it.each([
        'AshleyGraves_Krea2_byKonan.safetensors',
        'X40F7C8WA9TN0XW80MTTCT2TT0.safetensors.bak',
        'x40f7c8wa9tn0xw80mttct2tt0.safetensors',
        'X40F7C8WA9TN0XW80MTTCT2TT0_v2.safetensors',
        'MYCHARACTERLORAFORFLUXDEV1.safetensors',
      ])('keeps a name that only resembles one: %s', (name) => {
        const file = { id: 1, name, type: 'Model' };
        expect(
          resolveModelFileName({ model: lora, modelVersion: version, file, versionFiles: [file] })
        ).toBe(name);
      });
    });

    it('separates LoRA files whose names differ only in case', () => {
      const upper = { id: 1, name: 'B.safetensors', type: 'Model', metadata: {} };
      const lower = { id: 2, name: 'b.safetensors', type: 'Model', metadata: {} };
      const versionFiles = [upper, lower];

      expect(
        resolveModelFileName({ model: lora, modelVersion: version, file: upper, versionFiles })
      ).toBe('B_1.safetensors');
      expect(
        resolveModelFileName({ model: lora, modelVersion: version, file: lower, versionFiles })
      ).toBe('b_2.safetensors');
    });

    it('still separates two files on one LoRA version', () => {
      const a = { id: 1, name: 'shared.safetensors', type: 'Model', metadata: { fp: 'fp16' } };
      const b = { id: 2, name: 'shared.safetensors', type: 'Model', metadata: { fp: 'fp8' } };
      const versionFiles = [a, b];

      expect(
        resolveModelFileName({ model: lora, modelVersion: version, file: a, versionFiles })
      ).toBe('shared_fp16.safetensors');
      expect(
        resolveModelFileName({ model: lora, modelVersion: version, file: b, versionFiles })
      ).toBe('shared_fp8.safetensors');
    });
  });

  describe('a version name that repeats the model name', () => {
    const file = { id: 1, name: 'model.safetensors', type: 'Model' };
    const nameFor = (modelName: string, versionName: string) =>
      resolveModelFileName({
        model: { name: modelName, type: ModelType.Checkpoint },
        modelVersion: { name: versionName },
        file,
        versionFiles: [file],
      });

    it('does not leave a trailing separator when nothing is left of it', () => {
      expect(nameFor('Grace', 'Grace')).toBe('grace.safetensors');
    });

    it('does not double the segment when the repeat is spelled differently', () => {
      // `filenamize('Beet Cookie')` is `beetCookie`, which does not appear in the raw version name,
      // so stripping only the filenamized spelling left the whole thing behind.
      expect(nameFor('Beet Cookie', 'Beet Cookie')).toBe('beetCookie.safetensors');
      expect(nameFor('BB Bunny', 'BB Bunny')).toBe('bbBunny.safetensors');
    });

    it('keeps the part of the version name that is not the model name', () => {
      expect(nameFor('BB Bunny', 'BB Bunny v2')).toBe('bbBunny_v2.safetensors');
    });

    it('leaves an unrelated version name alone', () => {
      expect(nameFor('Realistic Vision', 'V5.1 Hyper (VAE)')).toBe(
        'realisticVision_v51HyperVAE.safetensors'
      );
    });
  });

  it('honours a name the creator set', () => {
    const file = { id: 1, name: jobIdName, overrideName: 'MyOwnName.safetensors', type: 'Model' };
    expect(
      resolveModelFileName({
        model: lora,
        modelVersion: { name: 'V1' },
        file,
        versionFiles: [file],
      })
    ).toBe('MyOwnName.safetensors');
  });

  it('keeps the stored name when the model name filenamizes to nothing', () => {
    const file = { id: 1, name: jobIdName, type: 'Model' };
    expect(
      resolveModelFileName({
        model: { name: 'キュアスパークル', type: ModelType.Checkpoint },
        modelVersion: { name: 'V1' },
        file,
        versionFiles: [file],
      })
    ).toBe(jobIdName);
  });
});

describe('sanitizeOverrideName', () => {
  const stored = 'X40F7C8WA9TN0XW80MTTCT2TT0.aB3dE6gH.safetensors';

  it('keeps a plain name', () => {
    expect(sanitizeOverrideName('My Bunny v2.safetensors', stored)).toBe('My Bunny v2.safetensors');
  });

  it('adds the stored extension, and keeps it when the creator typed another one', () => {
    expect(sanitizeOverrideName('My Bunny', stored)).toBe('My Bunny.safetensors');
    expect(sanitizeOverrideName('My Bunny.ckpt', stored)).toBe('My Bunny.ckpt.safetensors');
    expect(sanitizeOverrideName('My Bunny.SAFETENSORS', stored)).toBe('My Bunny.safetensors');
  });

  it.each([
    ['CR/LF', 'a\r\nSet-Cookie: x=1', 'a Set-Cookie_ x=1.safetensors'],
    ['a NUL and a tab', 'a\u0000b\tc', 'ab c.safetensors'],
    ['quotes', 'a"; filename="evil', 'a_; filename=_evil.safetensors'],
    ['slashes', 'models/sub\\name', 'models_sub_name.safetensors'],
    ['path traversal', '../../etc/passwd', '_.._etc_passwd.safetensors'],
    ['leading dots', '...hidden', 'hidden.safetensors'],
    ['a %XX the delivery path would decode', 'a%0D%0Ab%22', 'a_0D_0Ab_22.safetensors'],
    ['a bidi override', 'abc‮gpj.exe', 'abcgpj.exe.safetensors'],
  ])('neutralises %s', (_label, input, expected) => {
    expect(sanitizeOverrideName(input, stored)).toBe(expected);
  });

  it('drops an extension from a stored name that is not plain', () => {
    expect(sanitizeOverrideName('My Bunny', 'a.safe"\r\n%0D/x')).toBe('My Bunny');
    expect(sanitizeOverrideName('My Bunny', 'noextension')).toBe('My Bunny');
  });

  it('keeps non-ASCII names', () => {
    expect(sanitizeOverrideName('キュアスパークル', stored)).toBe('キュアスパークル.safetensors');
  });

  it('caps an over-long name in UTF-8 bytes and keeps the extension', () => {
    const ascii = sanitizeOverrideName('a'.repeat(1000), stored)!;
    expect(new TextEncoder().encode(ascii).length).toBe(MAX_OVERRIDE_NAME_BYTES);
    expect(ascii.endsWith('.safetensors')).toBe(true);

    const wide = sanitizeOverrideName('キ'.repeat(300), stored)!;
    expect(new TextEncoder().encode(wide).length).toBeLessThanOrEqual(MAX_OVERRIDE_NAME_BYTES);
    expect(wide).toMatch(/^キ+\.safetensors$/);
  });

  it('clears the override when nothing is left', () => {
    expect(sanitizeOverrideName('  ...  ', stored)).toBeNull();
    expect(sanitizeOverrideName('', stored)).toBeNull();
    expect(sanitizeOverrideName(null, stored)).toBeNull();
  });
});

describe('editorFileName', () => {
  const version = { name: 'v1' };
  const downloadNameOf = (file: { id: number; name: string; type: string }) =>
    resolveModelFileName({ model: lora, modelVersion: version, file, versionFiles: [file] });

  it('shows a trainer publish under the name its download uses, not the blob id', () => {
    const file = { id: 1, name: jobIdName, type: 'Model' };
    const shown = editorFileName({ ...file, downloadName: downloadNameOf(file) });
    expect(shown).toBe('bbBunny_v1.safetensors');
  });

  it('shows the rename over the download name', () => {
    const file = { id: 1, name: jobIdName, type: 'Model' };
    expect(
      editorFileName({
        ...file,
        overrideName: 'mine.safetensors',
        downloadName: downloadNameOf(file),
      })
    ).toBe('mine.safetensors');
  });

  it('falls back to the stored name when no download name came with it', () => {
    expect(editorFileName({ name: jobIdName })).toBe(jobIdName);
    expect(editorFileName({ name: jobIdName, downloadName: null })).toBe(jobIdName);
  });

  it('keeps a name the creator uploaded', () => {
    expect(
      editorFileName({ name: 'model.safetensors', downloadName: 'realisticVision_v1.safetensors' })
    ).toBe('model.safetensors');
  });
});

describe('servedModelFileName', () => {
  const naming = {
    modelId: 9,
    model: { name: 'Red title', type: ModelType.LORA },
    modelVersion: { name: 'Red v1' },
    file: { name: 'red_title_v1.safetensors', overrideName: 'Red title', type: 'Model' },
  };
  const served = (over: { name?: string; neutral?: boolean }) => ({
    models: new Map(over.name ? [[9, over.name]] : []),
    versions: new Map<number, string>(),
    neutral: new Set(over.neutral ? [9] : []),
  });

  it("names a neutral model's file by its type alone, override included", () => {
    expect(servedModelFileName(naming, served({ name: 'LoRA on Civitai', neutral: true }))).toBe(
      'LoRA.safetensors'
    );
  });

  it("gives each file on a neutral model's version its own name, free of the uploader's text", () => {
    const full = { id: 1, name: 'a.safetensors', type: 'Model', metadata: { size: 'full' } };
    const pruned = { id: 2, name: 'b.safetensors', type: 'Model', metadata: { size: 'pruned' } };
    // An uploader-set quantType outside the known values names nothing.
    const plain = {
      id: 3,
      name: 'c.safetensors',
      type: 'Model',
      metadata: { quantType: 'Red title', fp: 'Red title' },
    };
    const config = { id: 4, name: 'c.yaml', type: 'Config', metadata: {} };
    const versionFiles = [full, pruned, plain, config];
    const names = versionFiles.map((file) =>
      servedModelFileName({ ...naming, file, versionFiles }, served({ neutral: true }))
    );
    expect(names).toEqual([
      'LoRA_full.safetensors',
      'LoRA_pruned.safetensors',
      'LoRA_3.safetensors',
      'LoRA Config.yaml',
    ]);
    for (const name of names) expect(name).not.toMatch(/red/i);
  });

  it("drops a neutral file's extension when the stored one is not plain", () => {
    const spoofed = { ...naming, file: { ...naming.file, name: 'x.safe"ten‮sors%0d' } };
    expect(servedModelFileName(spoofed, served({ neutral: true }))).toBe('LoRA');
  });

  it("serves a .com-face model's file without the creator's override", () => {
    const overridden = { ...naming, file: { ...naming.file, overrideName: 'Creator Pick' } };
    // Keeps the uploaded name today; changes with a follow-up that names the file under the face.
    expect(servedModelFileName(overridden, served({ name: 'Safe title' }))).toBe(
      'red_title_v1.safetensors'
    );
    expect(servedModelFileName(overridden, served({}))).toBe('Creator Pick');
  });

  it('control: a model served under its stored names keeps the stored file name', () => {
    expect(servedModelFileName(naming, served({}))).toBe('Red title');
  });
});

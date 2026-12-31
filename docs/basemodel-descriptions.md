# Base model descriptions

> Each base model's `description` as `basemodel.constants.ts` had it before the catalogue cutover
> deleted that file, keyed by base model key. The catalogue's
> `base_model.description` is optional and unseeded (decision 2 in
> `docs/basemodel-catalogue-design.md`).

| Key                         | Description                                                                                           |
| --------------------------- | ----------------------------------------------------------------------------------------------------- |
| ACE Audio                   | ACE Audio music generation model                                                                      |
| ACE Music v1 Flash          | TimeDomain's open-weight model that generates songs with vocals from text, lyrics and style tags      |
| Anima                       | Image generation model from CircleStone Labs                                                          |
| AuraFlow                    | Open-source text-to-image model from Fal.ai with strong prompt adherence                              |
| Boogu                       | Boogu's unified multimodal image generation and editing model                                         |
| Chroma                      | Open-source model based on Flux architecture with improved color and composition                      |
| CogVideoX                   | Text-to-video diffusion model from Tsinghua University and ZhipuAI                                    |
| Ernie                       | Baidu's image generation model                                                                        |
| Flux 3 Video                | Black Forest Labs' FLUX 3 video generation model with native audio                                    |
| Flux.1 D                    | First generation Flux dev variant                                                                     |
| Flux.1 Kontext              | Flux variant specialized for context-aware image editing and generation                               |
| Flux.1 Krea                 | Krea-trained variant of Flux optimized for creative generation                                        |
| Flux.1 S                    | First generation Flux schnell variant                                                                 |
| Flux.2 D                    | Next-generation Flux with enhanced capabilities                                                       |
| Flux.2 Klein 4B             | Flux.2 Klein 4 billion parameter distilled model                                                      |
| Flux.2 Klein 4B-base        | Flux.2 Klein 4 billion parameter base model                                                           |
| Flux.2 Klein 9B             | Flux.2 Klein 9 billion parameter distilled model                                                      |
| Flux.2 Klein 9B-base        | Flux.2 Klein 9 billion parameter base model                                                           |
| Flux.3                      | Black Forest Labs' FLUX 3 image generation and editing model                                          |
| Flux.3 Klein                | Flux.3 Klein 5.6 billion parameter distilled model                                                    |
| Flux.3 Klein-base           | Flux.3 Klein 5.6 billion parameter base model                                                         |
| Grok                        | Image and video generation model from xAI                                                             |
| HappyHorse                  | Alibaba's video generation model with synchronized audio, supporting text-to-video and image-to-video |
| HiDream                     | High-resolution image generation model optimized for detailed outputs                                 |
| HiDream-O1                  | HiDream.ai's unified pixel-level transformer for text-to-image generation                             |
| Hunyuan 1                   | Diffusion transformer for bilingual Chinese-English image generation                                  |
| Hunyuan Video               | Video generation model with strong motion coherence                                                   |
| Hunyuan3D                   | Hunyuan3D image-to-3D generation (via Comfy)                                                          |
| Ideogram 4.0                | Ideogram, Inc.'s text-to-image generation model with strong typography                                |
| Ideogram 4.5                | Ideogram, Inc.'s text-to-image and image editing model with strong typography                         |
| Illustrious                 | SDXL-based model specialized for anime and illustration styles                                        |
| Imagen4                     | Text-to-image model with photorealistic capabilities                                                  |
| Kling                       | Kuaishou's video generation model                                                                     |
| Kolors                      | Kuaishou's bilingual image generation model with vibrant color output                                 |
| Krea 2                      | Krea AI's in-house image generation model                                                             |
| Krea 2 Turbo                | Krea 2 with Turbo distillation for reduced steps                                                      |
| Krea 3                      | Krea AI's image model for reference-driven generation and editing                                     |
| Lens                        | Civitai's image generation model                                                                      |
| LTXV                        | Lightricks' efficient video generation model for fast rendering                                       |
| LTXV 2.3                    | Lightricks' LTX Video 2.3 generation model                                                            |
| LTXV 2.5                    | Lightricks' LTX Video 2.5 generation model                                                            |
| LTXV2                       | Lightricks' next-generation video generation model                                                    |
| Lumina                      | Open-source model with strong foundations                                                             |
| MageFlow                    | Microsoft's native-resolution image generation and editing model                                      |
| MAI                         | Microsoft's photorealistic text-to-image and image-editing model                                      |
| Ming Image Design 0.1       | inclusionAI's image generation and editing model for graphic design                                   |
| Ming Image Design Layer 0.1 | inclusionAI's model for decomposing designs into transparent RGBA layers                              |
| MiniMax H3                  | MiniMax's video generation model with cinematic quality                                               |
| MiniMax Music 3             | MiniMax's full-song music generation model                                                            |
| Mochi                       | Genmo's video generation model with realistic motion synthesis                                        |
| MOSS Image                  | OpenMOSS's 5B text-to-image model, the Base and SFT releases                                          |
| Muse Image                  | Meta's agentic image generation and editing model                                                     |
| Nano Banana                 | Experimental image generation model                                                                   |
| NoobAI                      | SDXL-based model trained for anime and stylized content                                               |
| ODOR                        | Experimental diffusion model architecture                                                             |
| OpenAI                      | Image generation models including DALL-E                                                              |
| Other                       | Models that don't fit into standard categories                                                        |
| Pixal3D                     | Pixal3D image-to-3D generation (via Comfy)                                                            |
| PixArt a                    | Efficient transformer-based model with fast training and strong quality                               |
| PixArt E                    | Enhanced PixArt with 4K resolution support and improved detail                                        |
| Playground v2               | Playground AI's model optimized for aesthetic image generation                                        |
| PolyGen                     | Meshy text-to-3D / image-to-3D generation (via Fal)                                                   |
| Pony                        | SDXL-based model with extensive tag-based prompt support                                              |
| Pony V7                     | Latest Pony Diffusion built on AuraFlow architecture                                                  |
| Qwen                        | Multimodal model with image generation capabilities                                                   |
| Qwen 2                      | Next-generation Qwen image generation model                                                           |
| Qwen 2.1                    | Qwen's 7B model for text-to-image generation and multi-reference image editing                        |
| Qwen 3                      | Alibaba's Qwen 3 image generation model                                                               |
| Qwen 3.5                    | Alibaba's Qwen Image 3.5 text-to-image and editing model, run by fal                                  |
| Reve                        | Reve AI's controllable 4K text-to-image generation and editing model                                  |
| SD 1.4                      | The original Stable Diffusion with broad community support                                            |
| SD 1.5                      | The original Stable Diffusion with broad community support                                            |
| SD 1.5 Hyper                | SD 1.5 with Hyper optimization for reduced steps                                                      |
| SD 1.5 LCM                  | SD 1.5 with Latent Consistency Model for faster inference                                             |
| SD 2.0                      | Second generation SD with improved architecture                                                       |
| SD 2.0 768                  | SD 2.0 with 768px support                                                                             |
| SD 2.1                      | Second generation SD with improved architecture and 768px support                                     |
| SD 2.1 768                  | SD 2.1 with 768px support                                                                             |
| SD 2.1 Unclip               | SD 2.1 variant with image-to-image capabilities                                                       |
| SD 3                        | Multimodal diffusion transformer architecture                                                         |
| SD 3.5                      | Multimodal diffusion transformer architecture                                                         |
| SD 3.5 Large                | Multimodal diffusion transformer architecture                                                         |
| SD 3.5 Large Turbo          | Multimodal diffusion transformer architecture with turbo optimization                                 |
| SD 3.5 Medium               | Balanced SD3.5 variant optimized for quality and speed                                                |
| SDXL 0.9                    | High-resolution SD with improved prompt understanding and detail                                      |
| SDXL 1.0                    | High-resolution SD with improved prompt understanding and detail                                      |
| SDXL 1.0 LCM                | SDXL with Latent Consistency Model for faster inference                                               |
| SDXL Distilled              | Faster SDXL variants with reduced inference steps                                                     |
| SDXL Hyper                  | SDXL with Hyper optimization for reduced steps                                                        |
| SDXL Lightning              | SDXL with Lightning optimization for reduced steps                                                    |
| SDXL Turbo                  | SDXL with Turbo optimization for minimal steps                                                        |
| Seedance                    | ByteDance's video generation model                                                                    |
| Seedream                    | ByteDance's image generation model                                                                    |
| Sonilo                      | Sonilo's music and sound-effect generation model                                                      |
| Sora 2                      | Advanced video generation model                                                                       |
| Stable Cascade              | Cascaded latent diffusion model for high-resolution output                                            |
| SVD                         | Image-to-video diffusion model                                                                        |
| SVD XT                      | Extended SVD for longer video generation                                                              |
| Trellis.2                   | Trellis.2 image-to-3D generation (via Comfy)                                                          |
| Tripo                       | Tripo image-to-3D generation (via Fal)                                                                |
| Upscaler                    | Image upscaling models for increasing resolution                                                      |
| Veo 3                       | Latest video generation model from DeepMind                                                           |
| Vidu Q1                     | High-quality video generation model from Vidu                                                         |
| Wan Image 2.7               | Image generation model from Alibaba                                                                   |
| Wan Video                   | Base video generation model                                                                           |
| Wan Video 1.3B t2v          | Lightweight text-to-video model                                                                       |
| Wan Video 14B i2v 480p      | Image-to-video at 480p resolution                                                                     |
| Wan Video 14B i2v 720p      | Image-to-video at 720p resolution                                                                     |
| Wan Video 14B t2v           | Full-scale text-to-video model                                                                        |
| Wan Video 2.2 I2V-A14B      | Image-to-video 14B parameter model                                                                    |
| Wan Video 2.2 T2V-A14B      | Text-to-video 14B parameter model                                                                     |
| Wan Video 2.2 TI2V-5B       | Text/image-to-video 5B parameter model                                                                |
| Wan Video 2.5 I2V           | Latest image-to-video generation                                                                      |
| Wan Video 2.5 T2V           | Latest text-to-video generation                                                                       |
| Wan Video 2.7               | Video generation model from Alibaba                                                                   |
| Wan Video 3.0               | Video generation model from Alibaba                                                                   |
| YuE2                        | Multimodal Art Projection music generation from style and lyrics                                      |
| ZImageBase                  | Base image generation model                                                                           |
| ZImageTurbo                 | Fast turbo-optimized image generation model                                                           |

## Closing condition

Delete this file when the first reader of base model descriptions lands, copying each
description into its base model row in the same change. Until then it is the only copy: add a
new base model's description here.

import type { AdapterOptions } from "./types.js";
import { fileTypeFromBuffer } from 'file-type';
import type { ImageGenerationAdapter } from "adminforth";
import { afLogger, checkIfLinkInAllowedHosts } from "adminforth";

export default class ImageGenerationAdapterOpenAI implements ImageGenerationAdapter {
  options: AdapterOptions;

  private static allowedHostsWarningShown = false;

  constructor(options: AdapterOptions) {
    this.options = options;
    this.options.model = options.model || 'gpt-image-2.6-flare';
    if (!this.options.attachImagesAllowedHosts && !ImageGenerationAdapterOpenAI.allowedHostsWarningShown) {
      ImageGenerationAdapterOpenAI.allowedHostsWarningShown = true;
      afLogger.warn('OpenAI Image generation adapter: No attachImagesAllowedHosts specified, images will be downloaded from any host. This may be a security risk.');
    }
  }

  validate() {
    if (!this.options.openAiApiKey) {
      throw new Error("API Key is required");
    }
  }

  outputImagesMaxCountSupported(): number {
    return 10;
  }
  
  outputDimensionsSupported(): string[] {
    if (this.options.model.startsWith('gpt-image-1')) {
      return ['1024x1024', '1536x1024', '1024x1536', 'auto'];
    }
    return [
      '1024x1024', // square
      '1536x1024', // landscape
      '1024x1536', // portrait
      '2048x2048', // 2K square
      '2048x1152', // 2K landscape
      '3840x2160', // 4K landscape
      '2160x3840', // 4K portrait
      'auto', // default
    ];
  }

  inputFileExtensionSupported(): string[] {
    return ['png', 'jpg', 'jpeg'];
  }

  async generate(params: {
    prompt: string;
    inputFiles?: string[];
    size?: string;
    n?: number;
  }): Promise<{
    imageURLs?: string[];
    error?: string;
  }> {
    const { model } = this.options;
    const { prompt, inputFiles = [], size = this.outputDimensionsSupported()[0], n = 1 } = params;
    
    if (n > this.outputImagesMaxCountSupported()) {
      throw new Error(`For model "${model}", the maximum number of images is ${this.outputImagesMaxCountSupported()}`);
    }

    return await this.generateOrEditImage({ prompt, inputFiles, n, size });
  }


  stripLargeValuesInAnyObject(obj: any): any {
    if (typeof obj === 'string') {
      return obj.length > 100 ? obj.slice(0, 100) + '...' : obj;
    }
  
    if (Array.isArray(obj)) {
      return obj.map(item => this.stripLargeValuesInAnyObject(item));
    }
  
    if (obj && typeof obj === 'object') {
      return Object.fromEntries(
        Object.entries(obj).map(([key, value]) => [
          key,
          this.stripLargeValuesInAnyObject(value),
        ])
      );
    }
  
    return obj;
  }

  async guessMimeTypeByB64(b64: string): Promise<string> {
    // b64 is pure base64 string without data url prefix, so split will not work, we need to guess it
    const binaryData = Buffer.from(b64, 'base64');
    const fileType = await fileTypeFromBuffer(binaryData);

    return fileType?.mime || 'application/octet-stream'; // fallback if unknown
  }
  
  private async generateOrEditImage({
    prompt,
    inputFiles,
    n,
    size,
  }: {
    prompt: string;
    inputFiles: string[];
    n: number;
    size: string;
  }): Promise<{
    imageURLs?: string[];
    error?: string;
  }> {
    process.env.HEAVY_DEBUG && console.log('Generating image with prompt:', 
      this.stripLargeValuesInAnyObject(inputFiles), prompt, n, size);

    const authorization = `Bearer ${this.options.openAiApiKey}`;

    const model = this.options.model;

    if (inputFiles.length === 0) {
      const response = await fetch('https://api.openai.com/v1/images/generations', {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt, model, n, size, ...(this.options.extraParams || {}) }),
      });
      const responseBody = await response.json();
      if (!response.ok) {
        return { error: responseBody.error.message };
      }
      const images = responseBody.data ?? [];
      const imageURLs = images.map((item: any) => {
        if (item.url) {
          return item.url;
        }
        if (item.b64_json) {
          return `data:image/png;base64,${item.b64_json}`;
        }
        return null;
      }).filter((url: string | null) => url !== null);
  
      return { imageURLs };
    } else {
      const formData = new FormData();
      formData.append('prompt', prompt);
      formData.append('model', model);
      formData.append('n', n.toString());
      formData.append('size', size);

      if (this.options.extraParams) {
        for (const [key, value] of Object.entries(this.options.extraParams)) {
          formData.append(key, String(value));
        }
      }
        for (let i = 0; i < inputFiles.length; i++) {
          const fileUrl = inputFiles[i];
          let imageBytes: BlobPart;
          if (fileUrl.startsWith('http')) {
            try {
              checkIfLinkInAllowedHosts(fileUrl, this.options.attachImagesAllowedHosts);
              // an allowed host could redirect to an internal address, so redirects are not followed
              const responseImage = await fetch(fileUrl, { redirect: 'manual' });
              // a redirect comes back as its 3xx response and fails here too
              if (!responseImage.ok) {
                throw new Error(`Failed to fetch image from URL: ${fileUrl}, status: ${responseImage.status}`);
              }
              imageBytes = await responseImage.arrayBuffer();
            } catch (error) {
              console.error('Error fetching input file:', error);
              return { error: `Error attaching input files: ${error instanceof Error ? error.message : String(error)}` };
            }
          } else if (fileUrl.startsWith('data:')) {
            imageBytes = new Uint8Array(Buffer.from(fileUrl.split(',')[1], 'base64'));
          } else {
            throw new Error(`Unsupported file URL for attachment, it should be an absolute URL strating with http or a data URL, but got: ${fileUrl}`);
          }
          formData.append('image[]', new Blob([imageBytes], { type: 'image/png' }), `image_${i + 1}.png`);
        }

      try {
        // fetch sets the multipart Content-Type with its boundary itself
        const editResponse = await fetch('https://api.openai.com/v1/images/edits', {
          method: 'POST',
          headers: { Authorization: authorization },
          body: formData,
        });
        const editResponseBody = await editResponse.json();
        if (!editResponse.ok) {
          throw new Error(`status ${editResponse.status}: ${editResponseBody.error.message}`);
        }
        process.env.HEAVY_DEBUG && console.log('✏️ Edit response:', JSON.stringify( this.stripLargeValuesInAnyObject(editResponseBody)));
        return {
          imageURLs: await Promise.all(
            editResponseBody.data.map(async (image: any) => {
              const mimeTipe = await this.guessMimeTypeByB64(image.b64_json);
              return `data:${mimeTipe};base64,${image.b64_json}`
            }),
          ),
        }
      } catch (error) {
        console.error(`Error editing image: ${error.message}`);
        return { error: `Error generating image: ${error.message}` };
      }
      
    }
  }
}
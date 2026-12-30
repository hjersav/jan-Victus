/**
 * Default Models Service - Web implementation
 */

import { sanitizeModelId } from '@/lib/utils'
import {
  AIEngine,
  EngineManager,
  SessionInfo,
  SettingComponentProps,
  modelInfo,
  ThreadMessage,
  ContentType,
  events,
  DownloadEvent,
  UnloadResult,
} from '@janhq/core'
import { Model as CoreModel } from '@janhq/core'
import type { SpecDraftKind } from '@janhq/core'
import type {
  ModelsService,
  ModelCatalog,
  HuggingFaceRepo,
  HuggingFaceSearchOptions,
  CatalogModel,
  ModelValidationResult,
  EmbeddingModelReport,
  GpuOffloadReport,
  EngineVersionInfo,
} from './types'
import {
  extractToolContextFromContent,
  extractToolContextFromMetadata,
} from './tokenCountToolContext'

const SPLIT_GGUF_RE = /-\d{5}-of-\d{5}\.gguf$/i

const EXCLUDED_HF_PIPELINE_TAGS = new Set([
  'text-to-speech',
  'automatic-speech-recognition',
  'text-to-image',
  'image-to-image',
  'text-to-video',
  'image-to-video',
  'audio-to-audio',
  'audio-classification',
  'image-classification',
  'object-detection',
  'depth-estimation',
  'feature-extraction',
  'sentence-similarity',
])

const BOILERPLATE_HF_TAG_PREFIXES = [
  'region:',
  'arxiv:',
  'dataset:',
  'base_model:',
  'license:',
]

const BOILERPLATE_HF_TAGS = new Set([
  'endpoints_compatible',
  'gguf',
  'llama.cpp',
  'safetensors',
  'transformers',
])

const TOOL_SUPPORT_TAGS = new Set(['tool-use', 'function-calling', 'tools'])

const LIGHTWEIGHT_HF_EXPAND_FIELDS = [
  'downloads',
  'likes',
  'createdAt',
  'lastModified',
  'author',
  'tags',
  'pipeline_tag',
  'library_name',
  'siblings',
  'gated',
  'disabled',
  'private',
]

// TODO: Replace this with the actual provider later
const defaultProvider = 'llamacpp'

export class DefaultModelsService implements ModelsService {
  private getEngine(provider: string = defaultProvider) {
    return EngineManager.instance().get(provider) as AIEngine | undefined
  }

  async getModel(modelId: string): Promise<modelInfo | undefined> {
    return this.getEngine()?.get(modelId)
  }

  async getModelContextLimit(modelId: string, provider: string): Promise<number | undefined> {
    const engine = this.getEngine(provider) as (AIEngine & {
      getModelContextLimit?: (id: string) => Promise<number | undefined>
    }) | undefined
    if (!engine?.getModelContextLimit)
      throw new Error('This provider cannot read model context limits. Update its extension or check provider settings.')
    return engine.getModelContextLimit(modelId)
  }

  async fetchModels(): Promise<modelInfo[]> {
    return this.getEngine()?.list() ?? []
  }

  async fetchModelCatalog(): Promise<ModelCatalog> {
    try {
      const response = await fetch(MODEL_CATALOG_URL)

      if (!response.ok) {
        throw new Error(
          `Failed to fetch model catalog: ${response.status} ${response.statusText}`
        )
      }

      const catalog: ModelCatalog = await response.json()
      if (Array.isArray(catalog)) {
        return catalog.map((item) => {
          const normalizedDate = item.created_at || item.createdAt
          return normalizedDate ? { ...item, created_at: normalizedDate } : item
        })
      }
      return catalog
    } catch (error) {
      console.error('Error fetching model catalog:', error)
      throw new Error(
        `Failed to fetch model catalog: ${error instanceof Error ? error.message : 'Unknown error'}`
      )
    }
  }

  async fetchLatestJanModel(): Promise<CatalogModel | null> {
    try {
      const response = await fetch(LATEST_JAN_MODEL_URL)

      if (!response.ok) {
        console.error(
          `Failed to fetch latest Jan model: ${response.status} ${response.statusText}`
        )
        return null
      }

      const data = await response.json()

      const model: CatalogModel = Array.isArray(data) ? data[0] : data
      return model ?? null
    } catch (error) {
      console.error('Error fetching latest Jan model:', error)
      return null
    }
  }

  async fetchHuggingFaceRepo(
    repoId: string,
    hfToken?: string
  ): Promise<HuggingFaceRepo | null> {
    try {
      // Clean the repo ID to handle various input formats
      const cleanRepoId = repoId
        .replace(/^https?:\/\/huggingface\.co\//, '')
        .replace(/^huggingface\.co\//, '')
        .replace(/\/$/, '') // Remove trailing slash
        .trim()

      if (!cleanRepoId || !cleanRepoId.includes('/')) {
        return null
      }

      const response = await fetch(
        `https://huggingface.co/api/models/${cleanRepoId}?blobs=true&files_metadata=true`,
        {
          headers: hfToken
            ? {
                Authorization: `Bearer ${hfToken}`,
              }
            : {},
        }
      )

      if (!response.ok) {
        if (response.status === 404) {
          return null // Repository not found
        }
        throw new Error(
          `Failed to fetch HuggingFace repository: ${response.status} ${response.statusText}`
        )
      }

      const repoData = await response.json()
      return repoData
    } catch (error) {
      console.error('Error fetching HuggingFace repository:', error)
      return null
    }
  }

  async searchHuggingFaceModels(
    options?: HuggingFaceSearchOptions
  ): Promise<HuggingFaceRepo[]> {
    try {
      const params = new URLSearchParams()
      params.set('filter', 'gguf')
      params.set('sort', options?.sort ?? 'trendingScore')
      params.set('direction', '-1')
      params.set('limit', String(options?.limit ?? 40))

      const cleanedSearch = options?.search
        ?.replace(/^https?:\/\/huggingface\.co\//, '')
        .replace(/^huggingface\.co\//, '')
        .replace(/\/$/, '')
        .trim()

      if (cleanedSearch) {
        params.set('search', cleanedSearch)
      }

      for (const field of LIGHTWEIGHT_HF_EXPAND_FIELDS) {
        params.append('expand[]', field)
      }

      const response = await fetch(
        `https://huggingface.co/api/models?${params.toString()}`,
        {
          headers: options?.hfToken
            ? {
                Authorization: `Bearer ${options.hfToken}`,
              }
            : {},
        }
      )

      if (!response.ok) {
        console.error(
          `Failed to search HuggingFace models: ${response.status} ${response.statusText}`
        )
        return []
      }

      const data = await response.json()
      if (!Array.isArray(data)) {
        return []
      }

      return data.filter((repo: HuggingFaceRepo) => {
        if (repo.disabled === true) return false
        if (repo.library_name === 'mlx' || repo.tags?.includes('mlx')) {
          return false
        }
        if (
          repo.pipeline_tag &&
          EXCLUDED_HF_PIPELINE_TAGS.has(repo.pipeline_tag)
        ) {
          return false
        }
        const hasNonMmprojGguf =
          repo.siblings?.some((file) => {
            const name = file.rfilename.toLowerCase()
            return name.endsWith('.gguf') && !name.includes('mmproj')
          }) ?? false
        return hasNonMmprojGguf
      })
    } catch (error) {
      console.error('Error searching HuggingFace models:', error)
      return []
    }
  }

  convertHfRepoToCatalogModel(repo: HuggingFaceRepo): CatalogModel {
    // Format file size helper
    const formatFileSize = (size?: number) => {
      if (!size) return 'Unknown size'
      if (size < 1024 ** 3) return `${(size / 1024 ** 2).toFixed(1)} MB`
      return `${(size / 1024 ** 3).toFixed(1)} GB`
    }

    const repoId = repo.modelId || repo.id || ''
    const author =
      repo.author || (repoId.includes('/') ? repoId.split('/')[0] : '')
    const createdAt =
      repo.createdAt || repo.created_at || repo.lastModified || repo.last_modified

    // Extract GGUF files from the repository siblings
    const ggufFiles =
      repo.siblings?.filter((file) =>
        file.rfilename.toLowerCase().endsWith('.gguf')
      ) || []

    // Separate mmproj files from model GGUFs, and drop split shards that
    // llamacpp-extension's single-file importer cannot assemble.
    const nonMmprojGgufFiles = ggufFiles.filter(
      (file) => !file.rfilename.toLowerCase().includes('mmproj')
    )
    const regularGgufFiles = nonMmprojGgufFiles.filter(
      (file) => !SPLIT_GGUF_RE.test(file.rfilename)
    )
    const hasOnlySplitGgufs =
      regularGgufFiles.length === 0 && nonMmprojGgufFiles.length > 0

    const mmprojFiles = ggufFiles.filter((file) =>
      file.rfilename.toLowerCase().includes('mmproj')
    )

    // Convert regular GGUF files to quants format
    const quants = regularGgufFiles.map((file) => {
      // Generate model_id from filename (remove .gguf extension, case-insensitive)
      const modelId = file.rfilename.replace(/\.gguf$/i, '')

      return {
        model_id: `${author}/${sanitizeModelId(modelId)}`,
        path: `https://huggingface.co/${repoId}/resolve/main/${file.rfilename}`,
        file_size: formatFileSize(file.size ?? file.lfs?.size),
      }
    })

    // Convert mmproj files to mmproj_models format
    const mmprojModels = mmprojFiles.map((file) => {
      const modelId = file.rfilename.replace(/\.gguf$/i, '')

      return {
        model_id: sanitizeModelId(modelId),
        path: `https://huggingface.co/${repoId}/resolve/main/${file.rfilename}`,
        file_size: formatFileSize(file.size ?? file.lfs?.size),
      }
    })

    // Extract safetensors files (MLX models)
    const safetensorsFiles =
      repo.siblings?.filter((file) =>
        file.rfilename.toLowerCase().endsWith('.safetensors')
      ) || []

    // Check if this repository has MLX model files (safetensors + associated files)
    const hasMlxFiles =
      repo.library_name === 'mlx' || repo.tags?.includes('mlx')

    const safetensorsModels = safetensorsFiles.map((file) => {
      // Generate model_id from filename (remove .safetensors extension, case-insensitive)
      const modelId = file.rfilename.replace(/\.safetensors$/i, '')

      return {
        model_id: sanitizeModelId(modelId),
        path: `https://huggingface.co/${repoId}/resolve/main/${file.rfilename}`,
        file_size: formatFileSize(file.size ?? file.lfs?.size),
        sha256: file.lfs?.sha256,
      }
    })

    const hasTools =
      repo.tags?.some((tag) => TOOL_SUPPORT_TAGS.has(tag.toLowerCase())) ??
      false

    const isLiveUnhydrated =
      regularGgufFiles.length > 0 &&
      regularGgufFiles.every((f) => f.size == null && f.lfs?.size == null)

    const rawTags = repo.tags ?? []
    const meaningfulTags = rawTags.filter((tag) => {
      const lower = tag.toLowerCase()
      if (BOILERPLATE_HF_TAGS.has(lower)) return false
      return !BOILERPLATE_HF_TAG_PREFIXES.some((prefix) =>
        lower.startsWith(prefix)
      )
    })
    const displayTags = (meaningfulTags.length ? meaningfulTags : rawTags).slice(
      0,
      8
    )
    const tagsLine = displayTags.length
      ? `**Tags**: ${displayTags.join(', ')}`
      : ''
    const description = hasOnlySplitGgufs
      ? [
          'Multi-part split GGUF files — open on Hugging Face to download all shards.',
          tagsLine,
        ]
          .filter(Boolean)
          .join('\n\n')
      : tagsLine

    return {
      model_name: repoId,
      developer: author,
      downloads: repo.downloads || 0,
      likes: repo.likes,
      created_at: createdAt,
      tools: hasTools,
      is_live_hf: isLiveUnhydrated,
      num_quants: quants.length,
      quants: quants,
      num_mmproj: mmprojModels.length,
      mmproj_models: mmprojModels,
      safetensors_files: safetensorsModels,
      num_safetensors: safetensorsModels.length,
      is_mlx: hasMlxFiles,
      readme: `https://huggingface.co/${repoId}/resolve/main/README.md`,
      description,
    }
  }

  async updateModel(modelId: string, model: Partial<CoreModel>): Promise<void> {
    if (model.settings) {
      this.getEngine()?.updateSettings(
        model.settings as SettingComponentProps[]
      )
    }
    // Note: Model name/ID updates are handled at the provider level in the frontend
    // The engine doesn't have an update method for model metadata
    console.log('Model update request processed for modelId:', modelId)
  }

  async pullModel(
    id: string,
    modelPath: string,
    modelSha256?: string,
    modelSize?: number,
    mmprojPath?: string,
    mmprojSha256?: string,
    mmprojSize?: number,
    specDraftPath?: string,
    specDraftKind?: SpecDraftKind
  ): Promise<void> {
    return this.getEngine()?.import(id, {
      modelPath,
      mmprojPath,
      modelSha256,
      modelSize,
      mmprojSha256,
      mmprojSize,
      specDraftPath,
      specDraftKind,
    })
  }

  async pullModelWithMetadata(
    id: string,
    modelPath: string,
    mmprojPath?: string,
    hfToken?: string,
    skipVerification: boolean = true,
    specDraftPath?: string,
    specDraftKind?: SpecDraftKind
  ): Promise<void> {
    let modelSha256: string | undefined
    let modelSize: number | undefined
    let mmprojSha256: string | undefined
    let mmprojSize: number | undefined

    // Extract repo ID from model URL
    // URL format: https://huggingface.co/{repo}/resolve/main/{filename}
    const modelUrlMatch = modelPath.match(
      /https:\/\/huggingface\.co\/([^/]+\/[^/]+)\/resolve\/main\/(.+)/
    )

    if (modelUrlMatch && !skipVerification) {
      const [, repoId, modelFilename] = modelUrlMatch

      try {
        // Fetch real-time metadata from HuggingFace
        const repoInfo = await this.fetchHuggingFaceRepo(repoId, hfToken)

        if (repoInfo?.siblings) {
          // Find the specific model file
          const modelFile = repoInfo.siblings.find(
            (file) => file.rfilename === modelFilename
          )
          if (modelFile?.lfs) {
            modelSha256 = modelFile.lfs.sha256
            modelSize = modelFile.lfs.size
          }

          // If mmproj path provided, extract its metadata too
          if (mmprojPath) {
            const mmprojUrlMatch = mmprojPath.match(
              /https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/main\/(.+)/
            )
            if (mmprojUrlMatch) {
              const [, mmprojFilename] = mmprojUrlMatch
              const mmprojFile = repoInfo.siblings.find(
                (file) => file.rfilename === mmprojFilename
              )
              if (mmprojFile?.lfs) {
                mmprojSha256 = mmprojFile.lfs.sha256
                mmprojSize = mmprojFile.lfs.size
              }
            }
          }
        }
      } catch (error) {
        console.warn(
          'Failed to fetch HuggingFace metadata, proceeding without hash verification:',
          error
        )
        // Continue with download even if metadata fetch fails
      }
    }

    // Call the original pullModel with the fetched metadata
    try {
      return await this.pullModel(
        id,
        modelPath,
        modelSha256,
        modelSize,
        mmprojPath,
        mmprojSha256,
        mmprojSize,
        specDraftPath,
        specDraftKind
      )
    } catch (error) {
      // Emit download error event so the UI can clean up the stale downloading state
      events.emit(DownloadEvent.onFileDownloadError, {
        modelId: id,
        downloadType: 'Model',
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }

  async abortDownload(id: string): Promise<void> {
    const llamacppEngine = this.getEngine('llamacpp')
    try {
      await llamacppEngine?.abortImport(id)
    } finally {
      events.emit(DownloadEvent.onFileDownloadStopped, {
        modelId: id,
        downloadType: 'Model',
      })
    }
  }

  async pauseDownload(id: string): Promise<void> {
    const llamacppEngine = this.getEngine('llamacpp')
    await llamacppEngine?.pauseImport(id)
  }

  async deleteModel(id: string, provider?: string): Promise<void> {
    return this.getEngine(provider)?.delete(id)
  }

  async getActiveModels(provider?: string): Promise<string[]> {
    return this.getEngine(provider)?.getLoadedModels() ?? []
  }

  async stopModel(
    model: string,
    provider?: string
  ): Promise<UnloadResult | undefined> {
    return this.getEngine(provider)?.unload(model)
  }

  async stopAllModels(): Promise<void> {
    const llamaCppModels = await this.getActiveModels('llamacpp')
    if (llamaCppModels)
      await Promise.all(
        llamaCppModels.map((model) => this.stopModel(model, 'llamacpp'))
      )
  }

  async startModel(
    provider: ProviderObject,
    model: string,
    bypassAutoUnload: boolean = false
  ): Promise<SessionInfo | undefined> {
    const engine = this.getEngine(provider.provider)
    if (!engine) return undefined

    const loadedModels = await engine.getLoadedModels()
    if (loadedModels.includes(model)) return undefined

    // Find the model configuration to get settings
    const modelConfig = provider.models.find((m) => m.id === model)

    // Key mapping function to transform setting keys
    const mapSettingKey = (key: string): string => {
      const keyMappings: Record<string, string> = {
        ctx_len: 'ctx_size',
        ngl: 'n_gpu_layers',
      }
      return keyMappings[key] || key
    }

    const settings = modelConfig?.settings
      ? Object.fromEntries(
          Object.entries(modelConfig.settings).map(([key, value]) => [
            mapSettingKey(key),
            value.controller_props?.value,
          ])
        )
      : undefined

    return engine
      .load(model, settings, false, bypassAutoUnload)
      .catch((error) => {
        console.error(
          `Failed to start model ${model} for provider ${provider.provider}:`,
          error
        )
        throw error
      })
  }

  private reloadingModels = new Map<
    string,
    Promise<SessionInfo | undefined>
  >()

  // Force unload first: a crashed model still reports "loaded", so load() alone no-ops.
  async reloadModel(
    provider: ProviderObject,
    model: string
  ): Promise<SessionInfo | undefined> {
    const key = `${provider.provider}:${model}`
    const inflight = this.reloadingModels.get(key)
    if (inflight) return inflight
    const p = (async () => {
      await this.stopModel(model, provider.provider).catch(() => {})
      return this.startModel(provider, model)
    })().finally(() => this.reloadingModels.delete(key))
    this.reloadingModels.set(key, p)
    return p
  }

  async isToolSupported(modelId: string): Promise<boolean> {
    const engine = this.getEngine()
    if (!engine) return false

    return engine.isToolSupported(modelId)
  }

  async checkMmprojExistsAndUpdateOffloadMMprojSetting(
    modelId: string,
    updateProvider?: (
      providerName: string,
      data: Partial<ModelProvider>
    ) => void,
    getProviderByName?: (providerName: string) => ModelProvider | undefined
  ): Promise<{ exists: boolean; settingsUpdated: boolean }> {
    let settingsUpdated = false

    try {
      const engine = this.getEngine('llamacpp') as AIEngine & {
        checkMmprojExists?: (id: string) => Promise<boolean>
      }
      if (engine && typeof engine.checkMmprojExists === 'function') {
        const exists = await engine.checkMmprojExists(modelId)

        // If we have the store functions, use them; otherwise fall back to localStorage
        if (updateProvider && getProviderByName) {
          const provider = getProviderByName('llamacpp')
          if (provider) {
            const model = provider.models.find((m) => m.id === modelId)

            if (model?.settings) {
              const hasOffloadMmproj = 'offload_mmproj' in model.settings

              // If mmproj exists, add offload_mmproj setting (only if it doesn't exist)
              if (exists && !hasOffloadMmproj) {
                // Create updated models array with the new setting
                const updatedModels = provider.models.map((m) => {
                  if (m.id === modelId) {
                    return {
                      ...m,
                      settings: {
                        ...m.settings,
                        offload_mmproj: {
                          key: 'offload_mmproj',
                          title: 'Offload MMProj',
                          description:
                            'Offload multimodal projection model to GPU',
                          controller_type: 'checkbox',
                          controller_props: {
                            value: true,
                          },
                        },
                      },
                    }
                  }
                  return m
                })

                // Update the provider with the new models array
                updateProvider('llamacpp', { models: updatedModels })
                settingsUpdated = true
              }
            }
          }
        } else {
          // Fall back to localStorage approach for backwards compatibility
          try {
            const modelProviderData = JSON.parse(
              localStorage.getItem('model-provider') || '{}'
            )
            const llamacppProvider = modelProviderData.state?.providers?.find(
              (p: { provider: string }) => p.provider === 'llamacpp'
            )
            const model = llamacppProvider?.models?.find(
              (m: { id: string; settings?: Record<string, unknown> }) =>
                m.id === modelId
            )

            if (model?.settings) {
              // If mmproj exists, add offload_mmproj setting (only if it doesn't exist)
              if (exists) {
                if (!model.settings.offload_mmproj) {
                  model.settings.offload_mmproj = {
                    key: 'offload_mmproj',
                    title: 'Offload MMProj',
                    description: 'Offload multimodal projection layers to GPU',
                    controller_type: 'checkbox',
                    controller_props: {
                      value: true,
                    },
                  }
                  // Save updated settings back to localStorage
                  localStorage.setItem(
                    'model-provider',
                    JSON.stringify(modelProviderData)
                  )
                  settingsUpdated = true
                }
              }
            }
          } catch (localStorageError) {
            console.error(
              `Error checking localStorage for model ${modelId}:`,
              localStorageError
            )
          }
        }

        return { exists, settingsUpdated }
      }
    } catch (error) {
      console.error(`Error checking mmproj for model ${modelId}:`, error)
    }
    return { exists: false, settingsUpdated }
  }

  async checkMmprojExists(modelId: string): Promise<boolean> {
    try {
      const engine = this.getEngine('llamacpp') as AIEngine & {
        checkMmprojExists?: (id: string) => Promise<boolean>
      }
      if (engine && typeof engine.checkMmprojExists === 'function') {
        return await engine.checkMmprojExists(modelId)
      }
    } catch (error) {
      console.error(`Error checking mmproj for model ${modelId}:`, error)
    }
    return false
  }

  async getMtpInfo(modelId: string): Promise<{
    mtp_layers: number
    mtp: boolean
    spec_draft_n_max?: number
    spec_draft_n_min?: number
    spec_draft_p_min?: number
    spec_draft_sampling?: string
    spec_draft_n_ubatch?: number
  }> {
    try {
      const engine = this.getEngine('llamacpp') as AIEngine & {
        getMtpInfo?: (id: string) => Promise<{
          mtp_layers: number
          mtp: boolean
          spec_draft_n_max?: number
          spec_draft_n_min?: number
          spec_draft_p_min?: number
          spec_draft_sampling?: string
          spec_draft_n_ubatch?: number
        }>
      }
      if (engine && typeof engine.getMtpInfo === 'function') {
        return await engine.getMtpInfo(modelId)
      }
    } catch (error) {
      console.error(`Error reading MTP info for ${modelId}:`, error)
    }
    return { mtp_layers: 0, mtp: false }
  }

  async updateMtpSettings(
    modelId: string,
    patch: {
      mtp?: boolean
      spec_draft_n_max?: number | null
      spec_draft_n_min?: number | null
      spec_draft_p_min?: number | null
      spec_draft_sampling?: string | null
      spec_draft_n_ubatch?: number | null
    }
  ): Promise<void> {
    const engine = this.getEngine('llamacpp') as AIEngine & {
      updateMtpSettings?: (
        id: string,
        patch: {
          mtp?: boolean
          spec_draft_n_max?: number | null
          spec_draft_n_min?: number | null
          spec_draft_p_min?: number | null
          spec_draft_sampling?: string | null
          spec_draft_n_ubatch?: number | null
        }
      ) => Promise<void>
    }
    if (engine && typeof engine.updateMtpSettings === 'function') {
      await engine.updateMtpSettings(modelId, patch)
    }
  }

  async updateModelSettings(
    modelId: string,
    patch: Record<string, string | number | boolean | null | undefined>
  ): Promise<void> {
    const engine = this.getEngine('llamacpp') as AIEngine & {
      updateModelSettings?: (
        id: string,
        patch: Record<string, string | number | boolean | null | undefined>
      ) => Promise<void>
    }
    if (engine && typeof engine.updateModelSettings === 'function') {
      await engine.updateModelSettings(modelId, patch)
    }
  }

  async isModelSupported(
    modelPath: string,
    ctxSize?: number
  ): Promise<'RED' | 'YELLOW' | 'GREEN' | 'GREY'> {
    try {
      const engine = this.getEngine('llamacpp') as AIEngine & {
        isModelSupported?: (
          path: string,
          ctx_size?: number
        ) => Promise<'RED' | 'YELLOW' | 'GREEN'>
      }
      if (engine && typeof engine.isModelSupported === 'function') {
        return await engine.isModelSupported(modelPath, ctxSize)
      }
      // Fallback if method is not available
      console.warn('isModelSupported method not available in llamacpp engine')
      return 'YELLOW' // Conservative fallback
    } catch (error) {
      console.error(`Error checking model support for ${modelPath}:`, error)
      return 'GREY' // Error state, assume not supported
    }
  }

  async verifyEmbeddingModel(): Promise<EmbeddingModelReport> {
    try {
      const engine = this.getEngine('llamacpp') as AIEngine & {
        verifyEmbeddingModel?: () => Promise<EmbeddingModelReport>
      }
      if (engine && typeof engine.verifyEmbeddingModel === 'function') {
        return await engine.verifyEmbeddingModel()
      }
      return { status: 'warning', unavailable: true }
    } catch (error) {
      return {
        status: 'warning',
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /**
   * Asks the local engine to begin its first-run provisioning (backend download,
   * router start, embedding model). Deliberately fire-and-forget from the
   * caller's point of view: progress is reported by the readiness checks, and a
   * failure here must not stop the setup screen from advancing.
   */
  async startEngineSetup(): Promise<void> {
    try {
      const engine = this.getEngine('llamacpp') as AIEngine & {
        startFirstRunSetup?: () => Promise<void>
      }
      if (engine && typeof engine.startFirstRunSetup === 'function') {
        await engine.startFirstRunSetup()
      }
    } catch (error) {
      console.warn('Failed to start engine setup:', error)
    }
  }

  /**
   * Null on a build with no llamacpp engine (the web app) or if the call fails.
   * The caller renders nothing rather than a half-filled panel: an unknown
   * engine version is worse than no claim about it.
   */
  async getEngineVersion(): Promise<EngineVersionInfo | null> {
    try {
      const engine = this.getEngine('llamacpp') as AIEngine & {
        getEngineVersion?: () => Promise<{
          version: string
          tag: string
          build_number: string
          commit: string
        }>
      }
      if (engine && typeof engine.getEngineVersion === 'function') {
        const info = await engine.getEngineVersion()
        return {
          version: info.version,
          tag: info.tag,
          buildNumber: info.build_number,
          commit: info.commit,
        }
      }
    } catch (error) {
      console.warn('Failed to read the engine version:', error)
    }
    return null
  }

  async verifyGpuOffload(): Promise<GpuOffloadReport> {
    const unknown: GpuOffloadReport = {
      status: 'warning',
      backend: '',
      gpuExpected: false,
      engineDeviceCount: 0,
    }
    try {
      const engine = this.getEngine('llamacpp') as AIEngine & {
        verifyGpuOffload?: () => Promise<GpuOffloadReport>
      }
      if (engine && typeof engine.verifyGpuOffload === 'function') {
        return await engine.verifyGpuOffload()
      }
      return { ...unknown, unavailable: true }
    } catch (error) {
      return {
        ...unknown,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async validateGgufFile(filePath: string): Promise<ModelValidationResult> {
    try {
      const engine = this.getEngine('llamacpp') as AIEngine & {
        validateGgufFile?: (path: string) => Promise<ModelValidationResult>
      }

      if (engine && typeof engine.validateGgufFile === 'function') {
        return await engine.validateGgufFile(filePath)
      }

      // If the specific method isn't available, we can fallback to a basic check
      console.warn('validateGgufFile method not available in llamacpp engine')
      return {
        isValid: true, // Assume valid for now
        error: 'Validation method not available',
      }
    } catch (error) {
      console.error(`Error validating GGUF file ${filePath}:`, error)
      return {
        isValid: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      }
    }
  }

  async getTokensCount(
    modelId: string,
    messages: ThreadMessage[]
  ): Promise<number> {
    try {
      const engine = this.getEngine('llamacpp') as AIEngine & {
        getTokensCount?: (opts: {
          model: string
          messages: Array<{
            role: string
            content:
              | string
              | Array<{
                  type: string
                  text?: string
                  image_url?: {
                    detail?: string
                    url?: string
                  }
                }>
          }>
          chat_template_kwargs?: {
            enable_thinking: boolean
          }
        }) => Promise<number>
      }

      if (engine && typeof engine.getTokensCount === 'function') {
        // Transform Jan's ThreadMessage format to OpenAI chat completion format
        const transformedMessages = messages
          .map((message) => {
            // Handle different content types
            let content:
              | string
              | Array<{
                  type: string
                  text?: string
                  image_url?: {
                    detail?: string
                    url?: string
                  }
                }> = ''

            if (message.content && message.content.length > 0) {
              // Check if there are any image_url content types
              const hasImages = message.content.some(
                (content) => content.type === ContentType.Image
              )

              if (hasImages) {
                // For multimodal messages, preserve the array structure
                content = message.content.map((contentItem) => {
                  if (contentItem.type === ContentType.Text) {
                    return {
                      type: 'text',
                      text: contentItem.text?.value || '',
                    }
                  } else if (contentItem.type === ContentType.Image) {
                    return {
                      type: 'image_url',
                      image_url: {
                        detail: contentItem.image_url?.detail,
                        url: contentItem.image_url?.url || '',
                      },
                    }
                  }
                  // Fallback for unknown content types
                  return {
                    type: contentItem.type,
                    text: contentItem.text?.value,
                    image_url: contentItem.image_url,
                  }
                })
              } else {
                // For text-only messages, keep the string format
                const textContents = message.content
                  .filter(
                    (content) =>
                      content.type === ContentType.Text && content.text?.value
                  )
                  .map((content) => content.text?.value || '')

                content = textContents.join(' ')
              }
            }

            const toolContextFromContent = extractToolContextFromContent(message)
            const toolContextFromMetadata =
              toolContextFromContent.length > 0
                ? ''
                : extractToolContextFromMetadata(message)
            const toolContext = [toolContextFromContent, toolContextFromMetadata]
              .filter((entry) => entry.length > 0)
              .join('\n\n')
            if (toolContext.length > 0) {
              if (typeof content === 'string') {
                content = content ? `${content}\n\n${toolContext}` : toolContext
              } else if (Array.isArray(content)) {
                content = [
                  ...content,
                  {
                    type: 'text',
                    text: toolContext,
                  },
                ]
              }
            }

            return {
              role: message.role,
              content,
            }
          })
          .filter((msg) =>
            typeof msg.content === 'string'
              ? msg.content.trim() !== ''
              : Array.isArray(msg.content) && msg.content.length > 0
          ) // Filter out empty messages

        return await engine.getTokensCount({
          model: modelId,
          messages: transformedMessages,
          chat_template_kwargs: {
            enable_thinking: false,
          },
        })
      }

      // Fallback if method is not available
      console.warn('getTokensCount method not available in llamacpp engine')
      return 0
    } catch (error) {
      console.error(`Error getting tokens count for model ${modelId}:`, error)
      return 0
    }
  }
}

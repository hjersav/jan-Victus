/* eslint-disable @typescript-eslint/no-explicit-any */
import { useVirtualizer } from '@tanstack/react-virtual'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { route } from '@/constants/routes'
import { useModelSources } from '@/hooks/useModelSources'
import { cn, sanitizeModelId } from '@/lib/utils'
import { isSpecSidecar } from '@/lib/specDraft'
import {
  useState,
  useMemo,
  useEffect,
  ChangeEvent,
  useCallback,
  useRef,
  useTransition,
} from 'react'
import { useModelProvider } from '@/hooks/useModelProvider'
import { Card, CardItem } from '@/containers/Card'
import {
  extractModelName,
  extractDescription,
  selectDefaultQuant,
} from '@/lib/models'
import {
  IconChevronDown,
  IconChevronUp,
  IconDownload,
  IconFileCode,
  IconEye,
  IconSearch,
  IconTool,
} from '@tabler/icons-react'
import { Switch } from '@/components/ui/switch'
import { ModelInfoHoverCard } from '@/containers/ModelInfoHoverCard'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useServiceHub } from '@/hooks/useServiceHub'
import type { CatalogModel } from '@/services/models/types'
import HeaderPage from '@/containers/HeaderPage'
import { ChevronsUpDown, Loader } from 'lucide-react'
import { useTranslation } from '@/i18n/react-i18next-compat'
import Fuse from 'fuse.js'
import {
  cleanHubSearchQuery,
  prioritizeExactModelMatches,
} from './-searchRanking'
import { useGeneralSetting } from '@/hooks/useGeneralSetting'
import { DownloadButtonPlaceholder } from '@/containers/DownloadButton'
import { useShallow } from 'zustand/shallow'
import { ModelDownloadAction } from '@/containers/ModelDownloadAction'
import { DEFAULT_MODEL_QUANTIZATIONS } from '@/constants/models'
import { Button } from '@/components/ui/button'
import { RenderMarkdown } from '@/containers/RenderMarkdown'

type SearchParams = {
  repo: string
}

type QuantTier = {
  label: string
  className: string
}

function getQuantTier(modelId: string): QuantTier | null {
  const id = modelId.toLowerCase()
  if (/(^|[-_.])(f32|bf16|f16|q8|q6)([-_.]|$)/.test(id)) {
    return {
      label: 'Large',
      className:
        'bg-amber-500/10 text-amber-700 dark:text-amber-400',
    }
  }
  if (/(^|[-_.])(q5|q4_k|iq4)/.test(id)) {
    return {
      label: 'Balanced',
      className:
        'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
    }
  }
  if (/(^|[-_.])(iq2|iq3|q2|q3|q4_0|q4_1)/.test(id)) {
    return {
      label: 'Small',
      className: 'bg-blue-500/10 text-blue-600 dark:text-blue-400',
    }
  }
  return null
}

function canonicalRepoKey(
  model: Pick<CatalogModel, 'model_name' | 'developer'>
): string {
  const name = (model.model_name || '').trim()
  if (name.includes('/')) return name.toLowerCase()
  const dev = (model.developer || '').trim()
  return dev ? `${dev}/${name}`.toLowerCase() : name.toLowerCase()
}

function mergeCatalogAndLive(
  live: CatalogModel,
  curated: CatalogModel
): CatalogModel {
  const fresherDate =
    live.created_at || live.createdAt || curated.created_at || curated.createdAt
  if (live.is_live_hf) {
    return {
      ...curated,
      downloads: live.downloads ?? curated.downloads,
      likes: live.likes ?? curated.likes,
      ...(fresherDate ? { created_at: fresherDate } : {}),
      tools: curated.tools || live.tools,
    }
  }
  return {
    ...curated,
    ...live,
    downloads: live.downloads ?? curated.downloads,
    likes: live.likes ?? curated.likes,
    ...(fresherDate ? { created_at: fresherDate } : {}),
    description: curated.description || live.description,
    tools: curated.tools || live.tools,
    is_live_hf: false,
  }
}

export const Route = createFileRoute(route.hub.index as any)({
  component: HubContent,
  validateSearch: (search: Record<string, unknown>): SearchParams => ({
    repo: search.repo as SearchParams['repo'],
  }),
})

function HubContent() {
  const [isPending, startTransition] = useTransition()
  const parentRef = useRef(null)
  const huggingfaceToken = useGeneralSetting((state) => state.huggingfaceToken)
  const serviceHub = useServiceHub()

  const { t } = useTranslation()

  const sortOptions = [
    {
      value: 'trending',
      name: t('hub:sortTrending', { defaultValue: 'Trending' }),
    },
    { value: 'newest', name: t('hub:sortNewest') },
    { value: 'most-downloaded', name: t('hub:sortMostDownloaded') },
  ]
  const searchOptions = useMemo(
    () => ({
      includeScore: true,
      // Tighter than the 0.6 default so a precise query (e.g. a full HF
      // namespace) stops surfacing loosely-related catalog models.
      threshold: 0.3,
      // Repo ids are long; without this Fuse penalizes matches far from the
      // string start and misses substrings.
      ignoreLocation: true,
      keys: ['model_name', 'developer', 'quants.model_id'],
    }),
    []
  )

  const { sources, fetchSources, loading } = useModelSources(
    useShallow((state) => ({
      sources: state.sources,
      fetchSources: state.fetchSources,
      loading: state.loading,
    }))
  )

  const [searchValue, setSearchValue] = useState('')
  const [sortSelected, setSortSelected] = useState('trending')
  const [expandedModels, setExpandedModels] = useState<Record<string, boolean>>(
    {}
  )
  const [isSearching, setIsSearching] = useState(false)
  const [showOnlyDownloaded, setShowOnlyDownloaded] = useState(false)
  const [liveHfModels, setLiveHfModels] = useState<CatalogModel[]>([])
  const [exactHfRepo, setExactHfRepo] = useState<CatalogModel | null>(null)
  const [hydratedHfModels, setHydratedHfModels] = useState<
    Record<string, CatalogModel>
  >({})
  const [hydratingRepos, setHydratingRepos] = useState<Record<string, boolean>>(
    {}
  )
  const [isInitialLoad, setIsInitialLoad] = useState(true)
  const hfRequestIdRef = useRef(0)

  const toggleModelExpansion = useCallback(
    (model: CatalogModel) => {
      const willExpand = !expandedModels[model.model_name]
      setExpandedModels((prev) => ({
        ...prev,
        [model.model_name]: willExpand,
      }))

      if (!willExpand || !model.is_live_hf) return
      const key = canonicalRepoKey(model)
      if (hydratedHfModels[key] || hydratingRepos[key]) return

      setHydratingRepos((prev) => ({ ...prev, [key]: true }))
      serviceHub
        .models()
        .fetchHuggingFaceRepo(model.model_name, huggingfaceToken)
        .then((repoInfo) => {
          if (!repoInfo) return
          const hydrated = serviceHub
            .models()
            .convertHfRepoToCatalogModel(repoInfo)
          setHydratedHfModels((prev) => ({ ...prev, [key]: hydrated }))
        })
        .catch((error) => {
          console.error('Error hydrating HuggingFace repo sizes:', error)
        })
        .finally(() => {
          setHydratingRepos((prev) => {
            const next = { ...prev }
            delete next[key]
            return next
          })
        })
    },
    [
      expandedModels,
      hydratedHfModels,
      hydratingRepos,
      serviceHub,
      huggingfaceToken,
    ]
  )

  // Non-MLX curated catalog models
  const catalogModels = useMemo(() => {
    return sources.filter((m) => !m.is_mlx)
  }, [sources])

  // Filtered models (debounced search)
  const [debouncedSearchValue, setDebouncedSearchValue] = useState(searchValue)

  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedSearchValue(searchValue)
    }, 300)
    return () => clearTimeout(handler)
  }, [searchValue])

  // Live Hugging Face browse & keyword search
  useEffect(() => {
    if (showOnlyDownloaded) {
      setLiveHfModels([])
      setExactHfRepo(null)
      setIsSearching(false)
      return
    }

    const reqId = ++hfRequestIdRef.current
    const rawQuery = debouncedSearchValue.trim()
    const cleaned = cleanHubSearchQuery(rawQuery)
    setIsSearching(true)

    const run = async () => {
      try {
        if (cleaned.length >= 2) {
          const hfSort =
            sortSelected === 'newest'
              ? 'createdAt'
              : sortSelected === 'most-downloaded'
                ? 'downloads'
                : 'trendingScore'

          const isExactRepoQuery =
            rawQuery.includes('/') || rawQuery.startsWith('http')

          let exactRepo: CatalogModel | null = null
          let repos = [] as Awaited<
            ReturnType<ReturnType<typeof serviceHub.models>['searchHuggingFaceModels']>
          >

          if (isExactRepoQuery) {
            const [repoInfo, searchResults] = await Promise.all([
              serviceHub
                .models()
                .fetchHuggingFaceRepo(rawQuery, huggingfaceToken),
              serviceHub.models().searchHuggingFaceModels({
                search: cleaned,
                sort: hfSort,
                limit: 25,
                hfToken: huggingfaceToken,
              }),
            ])
            if (repoInfo) {
              const converted = serviceHub
                .models()
                .convertHfRepoToCatalogModel(repoInfo)
              if (!converted.is_mlx) {
                exactRepo = converted
              }
            }
            repos = searchResults
          } else {
            repos = await serviceHub.models().searchHuggingFaceModels({
              search: cleaned,
              sort: hfSort,
              limit: 30,
              hfToken: huggingfaceToken,
            })
          }

          const convertedList = repos
            .map((repo) => serviceHub.models().convertHfRepoToCatalogModel(repo))
            .filter((m) => !m.is_mlx)

          if (reqId === hfRequestIdRef.current) {
            setExactHfRepo(exactRepo)
            setLiveHfModels(convertedList)
          }
        } else {
          let repos = [] as Awaited<
            ReturnType<ReturnType<typeof serviceHub.models>['searchHuggingFaceModels']>
          >

          if (sortSelected === 'most-downloaded') {
            repos = await serviceHub.models().searchHuggingFaceModels({
              sort: 'downloads',
              limit: 40,
              hfToken: huggingfaceToken,
            })
          } else if (sortSelected === 'newest') {
            const [trendingRepos, recentRepos] = await Promise.all([
              serviceHub.models().searchHuggingFaceModels({
                sort: 'trendingScore',
                limit: 40,
                hfToken: huggingfaceToken,
              }),
              serviceHub.models().searchHuggingFaceModels({
                sort: 'lastModified',
                limit: 25,
                hfToken: huggingfaceToken,
              }),
            ])
            const seenIds = new Set<string>()
            const combined = []
            for (const r of trendingRepos) {
              if (!seenIds.has(r.id)) {
                seenIds.add(r.id)
                combined.push(r)
              }
            }
            for (const r of recentRepos) {
              if (
                !seenIds.has(r.id) &&
                ((r.downloads || 0) >= 50 || (r.likes || 0) >= 5)
              ) {
                seenIds.add(r.id)
                combined.push(r)
              }
            }
            repos = combined
          } else {
            repos = await serviceHub.models().searchHuggingFaceModels({
              sort: 'trendingScore',
              limit: 40,
              hfToken: huggingfaceToken,
            })
          }

          const convertedList = repos
            .map((repo) => serviceHub.models().convertHfRepoToCatalogModel(repo))
            .filter((m) => !m.is_mlx)

          if (reqId === hfRequestIdRef.current) {
            setExactHfRepo(null)
            setLiveHfModels(convertedList)
          }
        }
      } catch (error) {
        console.error('Error fetching HuggingFace models:', error)
      } finally {
        if (reqId === hfRequestIdRef.current) {
          setIsSearching(false)
        }
      }
    }

    void run()
  }, [
    debouncedSearchValue,
    sortSelected,
    showOnlyDownloaded,
    huggingfaceToken,
    serviceHub,
  ])

  const filteredModels = useMemo(() => {
    const hydrate = (model: CatalogModel): CatalogModel => {
      const key = canonicalRepoKey(model)
      return hydratedHfModels[key] ?? model
    }

    const withSplitSpecs = (model: CatalogModel): CatalogModel => ({
      ...model,
      quants: model.quants?.filter((q) => !isSpecSidecar(q)),
      specQuants: model.quants?.filter((q) => isSpecSidecar(q)),
    })

    const curatedByKey = new Map<string, CatalogModel>()
    for (const m of catalogModels) {
      curatedByKey.set(canonicalRepoKey(m), m)
    }

    const rawQuery = debouncedSearchValue.trim()
    const cleanedSearchValue = cleanHubSearchQuery(rawQuery)
    const isSearchMode = cleanedSearchValue.length >= 2

    let filtered: CatalogModel[]

    if (showOnlyDownloaded) {
      const combinedMap = new Map<string, CatalogModel>()
      for (const m of catalogModels) {
        combinedMap.set(canonicalRepoKey(m), m)
      }
      for (const rawLive of liveHfModels) {
        const live = hydrate(rawLive)
        const key = canonicalRepoKey(live)
        const curated = combinedMap.get(key)
        combinedMap.set(key, curated ? mergeCatalogAndLive(live, curated) : live)
      }
      let pool = Array.from(combinedMap.values()).map(withSplitSpecs)

      if (cleanedSearchValue.length) {
        const fuse = new Fuse(pool, searchOptions)
        pool = prioritizeExactModelMatches(
          fuse.search(cleanedSearchValue).map((result) => result.item),
          cleanedSearchValue
        )
      }

      const downloadedIds = new Set(
        (useModelProvider.getState().getProviderByName('llamacpp')?.models ?? []).map(
          (m: { id: string }) => m.id
        )
      )

      filtered = pool
        .map((model) => ({
          ...model,
          quants: model.quants?.filter((variant) => {
            const devVariantId = variant.model_id.includes('/')
              ? sanitizeModelId(variant.model_id)
              : `${model.developer}/${sanitizeModelId(variant.model_id)}`
            return (
              downloadedIds.has(variant.model_id) ||
              downloadedIds.has(devVariantId)
            )
          }),
        }))
        .filter((model) => (model.quants?.length ?? 0) > 0)

      return filtered
    }

    if (isSearchMode) {
      const fuse = new Fuse(catalogModels, searchOptions)
      const catalogMatches = fuse
        .search(cleanedSearchValue)
        .map((result) => result.item)

      const mergedMap = new Map<string, CatalogModel>()
      const orderedKeys: string[] = []

      const pushModel = (model: CatalogModel) => {
        const key = canonicalRepoKey(model)
        const existing = mergedMap.get(key)
        if (!existing) {
          mergedMap.set(key, model)
          orderedKeys.push(key)
        } else {
          mergedMap.set(key, mergeCatalogAndLive(model, existing))
        }
      }

      const hydratedExact = exactHfRepo ? hydrate(exactHfRepo) : null
      const exactKey = hydratedExact ? canonicalRepoKey(hydratedExact) : null
      if (hydratedExact) {
        pushModel(hydratedExact)
      }

      for (const rawLive of liveHfModels) {
        const live = hydrate(rawLive)
        const curated = curatedByKey.get(canonicalRepoKey(live))
        pushModel(curated ? mergeCatalogAndLive(live, curated) : live)
      }

      for (const curated of catalogMatches) {
        pushModel(curated)
      }

      const allMerged = orderedKeys
        .map((k) => mergedMap.get(k)!)
        .map(withSplitSpecs)

      if (exactKey) {
        const pinned = allMerged.find((m) => canonicalRepoKey(m) === exactKey)
        const rest = allMerged.filter((m) => canonicalRepoKey(m) !== exactKey)
        const rankedRest = prioritizeExactModelMatches(rest, cleanedSearchValue)
        filtered = pinned ? [pinned, ...rankedRest] : rankedRest
      } else {
        filtered = prioritizeExactModelMatches(allMerged, cleanedSearchValue)
      }

      return filtered
    }

    // Browse mode
    const mergedMap = new Map<string, CatalogModel>()
    const liveOrderKeys: string[] = []

    for (const rawLive of liveHfModels) {
      const live = hydrate(rawLive)
      const key = canonicalRepoKey(live)
      if (!mergedMap.has(key)) {
        liveOrderKeys.push(key)
        const curated = curatedByKey.get(key)
        mergedMap.set(key, curated ? mergeCatalogAndLive(live, curated) : live)
      }
    }

    const remainingCatalog: CatalogModel[] = []
    for (const curated of catalogModels) {
      const key = canonicalRepoKey(curated)
      if (!mergedMap.has(key)) {
        mergedMap.set(key, curated)
        remainingCatalog.push(curated)
      }
    }

    const allBrowse = Array.from(mergedMap.values()).map(withSplitSpecs)

    if (sortSelected === 'most-downloaded') {
      filtered = allBrowse.sort(
        (a, b) => (b.downloads || 0) - (a.downloads || 0)
      )
    } else if (sortSelected === 'newest') {
      filtered = allBrowse.sort(
        (a, b) =>
          new Date(b.created_at || b.createdAt || 0).getTime() -
          new Date(a.created_at || a.createdAt || 0).getTime()
      )
    } else {
      // Trending: keep live HF trending order first, then curated models by date
      const liveFirst = liveOrderKeys
        .map((k) => mergedMap.get(k)!)
        .map(withSplitSpecs)
      const catalogTail = remainingCatalog
        .sort(
          (a, b) =>
            new Date(b.created_at || b.createdAt || 0).getTime() -
            new Date(a.created_at || a.createdAt || 0).getTime()
        )
        .map(withSplitSpecs)
      filtered = [...liveFirst, ...catalogTail]
    }

    // Apply single-character client-side filter if user typed 1 char
    if (cleanedSearchValue.length === 1) {
      const fuse = new Fuse(filtered, searchOptions)
      filtered = prioritizeExactModelMatches(
        fuse.search(cleanedSearchValue).map((result) => result.item),
        cleanedSearchValue
      )
    }

    return filtered
  }, [
    catalogModels,
    liveHfModels,
    exactHfRepo,
    hydratedHfModels,
    debouncedSearchValue,
    showOnlyDownloaded,
    sortSelected,
    searchOptions,
  ])

  // Dynamic estimate size based on model state
  const estimateSize = useCallback(
    (index: number) => {
      const model = filteredModels[index]
      if (!model) return 100
      // Base height + variants height if expanded
      const baseHeight = 95
      const variantHeight = 36
      const expanded = expandedModels[model.model_name]
      return expanded && (model.quants?.length ?? 0) > 1
        ? baseHeight + (model.quants?.length ?? 0) * variantHeight
        : baseHeight
    },
    [expandedModels, filteredModels]
  )

  // The virtualizer - only enable when we have models
  const rowVirtualizer = useVirtualizer(
    filteredModels.length > 0
      ? {
          count: filteredModels.length,
          getScrollElement: () => parentRef.current,
          estimateSize,
          overscan: 8,
          measureElement: (el: HTMLElement) => el.getBoundingClientRect().height,
        }
      : { count: 0, getScrollElement: () => null, estimateSize: () => 0 }
  )

  useEffect(() => {
    // Use startTransition to keep UI responsive during data fetch
    startTransition(() => {
      fetchSources()
    })
  }, [fetchSources])

  // Reset initial load state after data loads or on filter change
  useEffect(() => {
    if (!isInitialLoad) return

    // Hide skeleton after a short delay to show loading state
    const timer = setTimeout(() => setIsInitialLoad(false), 150)
    return () => clearTimeout(timer)
  }, [isInitialLoad, filteredModels.length])

  const handleSearchChange = (e: ChangeEvent<HTMLInputElement>) => {
    setSearchValue(e.target.value)
    setExactHfRepo(null)
  }

  const navigate = useNavigate()

  const isRecommendedModel = useCallback((modelId: string) => {
    return (extractModelName(modelId)?.toLowerCase() ===
      'jan-nano-gguf') as boolean
  }, [])

  const handleUseModel = useCallback(
    (modelId: string) => {
      navigate({
        to: route.home,
        params: {},
        search: {
          threadModel: {
            id: modelId,
            provider: 'llamacpp',
          },
        },
      })
    },
    [navigate]
  )

  const renderFilter = () => {
    return (
      <>
        {/* Sort dropdown - always visible */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm">
              {
                sortOptions.find((option) => option.value === sortSelected)
                  ?.name
              }
              <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground ml-2" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="bottom" align="end">
            {sortOptions.map((option) => (
              <DropdownMenuItem
                className={cn(
                  'cursor-pointer my-0.5',
                  sortSelected === option.value && 'bg-secondary'
                )}
                key={option.value}
                onClick={() => {
                  setIsInitialLoad(true)
                  setSortSelected(option.value)
                }}
              >
                {option.name}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="flex items-center gap-2">
          <Switch
            checked={showOnlyDownloaded}
            onCheckedChange={(checked) => {
              setIsInitialLoad(true)
              setShowOnlyDownloaded(checked)
              if (checked) {
                setExactHfRepo(null)
                setLiveHfModels([])
              }
            }}
          />
          <span className="text-xs text-foreground font-medium whitespace-nowrap">
            {t('hub:downloaded')}
          </span>
        </div>
      </>
    )
  }

  return (
    <div className="flex flex-col h-svh w-full">
      <div className="flex flex-col h-full w-full ">
        <HeaderPage>
          <div className={cn("pr-3 py-3  h-10 w-full flex items-center justify-between relative z-20", !IS_MACOS && "pr-30")}>
            <div className="flex items-center gap-2 w-full">
              {isSearching ? (
                <Loader className="shrink-0 size-4 animate-spin text-muted-foreground" />
              ) : (
                <IconSearch
                  className="shrink-0 text-muted-foreground"
                  size={14}
                />
              )}
              <input
                placeholder={t('hub:searchPlaceholder')}
                value={searchValue}
                onChange={handleSearchChange}
                className="w-full focus:outline-none"
              />
            </div>
            <div className="sm:flex items-center gap-2 shrink-0 hidden">
              {renderFilter()}
            </div>
          </div>
        </HeaderPage>
        <div ref={parentRef} className="p-4 w-full h-[calc(100%-60px)] overflow-y-auto! first-step-setup-local-provider">
          <div className="flex flex-col h-full justify-between gap-4 gap-y-3 w-full md:w-4/5 xl:w-4/6 mx-auto">
            {/* Show skeleton immediately on navigation, then show actual content when loaded */}
            {(isInitialLoad || (loading && !filteredModels.length)) ? (
              // Skeleton loading state for better perceived performance
              <div className="flex flex-col gap-3 animate-pulse">
                {[...Array(5)].map((_, i) => (
                  <div
                    key={i}
                    className="bg-card border border-border rounded-lg p-4"
                  >
                    <div className="flex items-center justify-between gap-x-2">
                      <div className="h-5 bg-muted rounded w-1/3" />
                      <div className="flex items-center gap-3">
                        <div className="h-4 bg-muted rounded w-20" />
                        <div className="h-8 w-8 bg-muted rounded" />
                      </div>
                    </div>
                    <div className="mt-3 h-4 bg-muted rounded w-full" />
                    <div className="mt-2 h-4 bg-muted rounded w-2/3" />
                    <div className="flex items-center gap-4 mt-3">
                      <div className="h-4 bg-muted rounded w-16" />
                      <div className="h-4 bg-muted rounded w-16" />
                    </div>
                  </div>
                ))}
              </div>
            ) : filteredModels.length === 0 ? (
              <div className="flex items-center justify-center">
                <div className="text-center text-muted-foreground">
                  {t('hub:noModels')}
                </div>
              </div>
            ) : (
              <div
                className={cn(
                  'flex flex-col pb-2 mb-2 transition-opacity duration-200',
                  isPending ? 'opacity-70' : 'opacity-100'
                )}
              >
                <div className="flex items-center gap-2 justify-end sm:hidden">
                  {renderFilter()}
                </div>
                <div
                  style={{
                    height: `${rowVirtualizer.getTotalSize()}px`,
                    width: '100%',
                    position: 'relative',
                  }}
                >
                  {rowVirtualizer.getVirtualItems().map((virtualItem) => (
                    <div
                      key={virtualItem.key}
                      data-index={virtualItem.index}
                      ref={rowVirtualizer.measureElement}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        transform: `translateY(${virtualItem.start}px)`,
                        paddingBottom: 8,
                      }}
                    >
                      <Card
                        header={
                          <div className="flex items-start justify-between gap-x-3">
                            <div
                              className="cursor-pointer min-w-0 flex-1"
                              onClick={() => {
                                const name =
                                  filteredModels[virtualItem.index].model_name
                                const isHfRepo = name.includes('/')
                                navigate({
                                  to: route.hub.model,
                                  params: {
                                    modelId: isHfRepo
                                      ? name.split('/').pop()!
                                      : name,
                                  },
                                  search: isHfRepo ? { repo: name } : {},
                                })
                              }}
                            >
                              <h1
                                className={cn(
                                  'text-foreground font-medium text-base capitalize sm:max-w-none',
                                  isRecommendedModel(
                                    filteredModels[virtualItem.index]
                                      .model_name
                                  )
                                    ? 'hub-model-card-step'
                                    : ''
                                )}
                                title={
                                  extractModelName(
                                    filteredModels[virtualItem.index]
                                      .model_name
                                  ) || ''
                                }
                              >
                                {extractModelName(
                                  filteredModels[virtualItem.index].model_name
                                ) || ''}
                              </h1>
                            </div>
                            <div className="shrink-0 flex flex-col items-end gap-2">
                              <div className="flex items-center gap-2">
                                {(() => {
                                  const defaultQuant = selectDefaultQuant(
                                    filteredModels[virtualItem.index].quants,
                                    DEFAULT_MODEL_QUANTIZATIONS
                                  )
                                  return (
                                    <>
                                      {defaultQuant?.file_size &&
                                        defaultQuant.file_size !==
                                          'Unknown size' && (
                                          <span className="text-muted-foreground font-medium text-xs">
                                            {defaultQuant.file_size}
                                          </span>
                                        )}
                                      <ModelInfoHoverCard
                                        model={filteredModels[virtualItem.index]}
                                        defaultModelQuantizations={
                                          DEFAULT_MODEL_QUANTIZATIONS
                                        }
                                        variant={defaultQuant}
                                        isDefaultVariant={true}
                                      />
                                    </>
                                  )
                                })()}
                              </div>
                              <DownloadButtonPlaceholder
                                model={filteredModels[virtualItem.index]}
                                handleUseModel={handleUseModel}
                              />
                            </div>
                          </div>
                        }
                      >
                        <div className="line-clamp-2 mt-3 text-muted-foreground leading-normal">
                          <RenderMarkdown
                            className="select-none reset-heading"
                            content={
                              extractDescription(
                                filteredModels[virtualItem.index]?.description
                              ) || ''
                            }
                          />
                        </div>
                        <div className="flex items-center gap-2 mt-2">
                          <span className="capitalize text-foreground">
                            {t('hub:by')}{' '}
                            {filteredModels[virtualItem.index]?.developer}
                          </span>
                          <div className="flex items-center gap-4 ml-2">
                            <div className="flex items-center gap-1">
                              <IconDownload
                                size={18}
                                className="text-muted-foreground"
                                title={t('hub:downloads')}
                              />
                              <span className="text-foreground">
                                {filteredModels[virtualItem.index]
                                  .downloads || 0}
                              </span>
                            </div>
                            <div className="flex items-center gap-1">
                              <IconFileCode
                                size={20}
                                className="text-muted-foreground"
                                title={t('hub:variants')}
                              />
                              <span className="text-foreground">
                                {filteredModels[virtualItem.index].quants
                                  ?.length || 0}
                              </span>
                            </div>
                            <div className="flex gap-1.5 items-center">
                              {(filteredModels[virtualItem.index].num_mmproj ?? 0) >
                                0 && (
                                <span className="inline-flex items-center gap-1 text-xs font-medium px-1.5 py-0.5 rounded bg-secondary text-foreground/80">
                                  <IconEye size={13} />
                                  {t('multimodal')}
                                </span>
                              )}
                              {filteredModels[virtualItem.index].tools && (
                                <span className="inline-flex items-center gap-1 text-xs font-medium px-1.5 py-0.5 rounded bg-secondary text-foreground/80">
                                  <IconTool size={13} />
                                  {t('tools')}
                                </span>
                              )}
                            </div>
                          </div>
                          {(filteredModels[virtualItem.index].quants?.length ?? 0) >
                            1 && (
                            <button
                              className="flex items-center gap-1 hub-show-variants-step ml-auto"
                              onClick={() =>
                                toggleModelExpansion(
                                  filteredModels[virtualItem.index]
                                )
                              }
                            >
                              <span className="text-foreground">
                                {t('hub:showVariants')}
                              </span>
                              {expandedModels[
                                filteredModels[virtualItem.index].model_name
                              ] ? (
                                <IconChevronUp
                                  size={18}
                                  className="text-muted-foreground"
                                />
                              ) : (
                                <IconChevronDown
                                  size={18}
                                  className="text-muted-foreground"
                                />
                              )}
                            </button>
                          )}
                        </div>
                        {expandedModels[
                          filteredModels[virtualItem.index].model_name
                        ] &&
                          (filteredModels[virtualItem.index].quants?.length ?? 0) >
                            0 &&
                          (() => {
                            const quants =
                              filteredModels[virtualItem.index].quants ?? []
                            const recommendedId = selectDefaultQuant(
                              quants,
                              DEFAULT_MODEL_QUANTIZATIONS
                            )?.model_id
                            const isHydrating =
                              hydratingRepos[
                                canonicalRepoKey(
                                  filteredModels[virtualItem.index]
                                )
                              ]
                            return (
                            <div className="mt-5">
                              {isHydrating && (
                                <div className="flex items-center gap-2 text-xs text-muted-foreground pb-2">
                                  <Loader className="size-3 animate-spin" />
                                  <span>Loading file sizes...</span>
                                </div>
                              )}
                              {quants.map(
                                (variant) => (
                                  <CardItem
                                    key={variant.model_id}
                                    title={
                                      <div className="flex items-center gap-2">
                                        <span>{variant.model_id}</span>
                                        {(() => {
                                          const tier = getQuantTier(
                                            variant.model_id
                                          )
                                          return tier ? (
                                            <span
                                              className={cn(
                                                'text-xs font-medium px-1.5 py-0.5 rounded',
                                                tier.className
                                              )}
                                            >
                                              {tier.label}
                                            </span>
                                          ) : null
                                        })()}
                                        {variant.model_id === recommendedId && (
                                          <span className="text-xs font-medium px-1.5 py-0.5 rounded bg-primary/10 text-primary">
                                            Recommended
                                          </span>
                                        )}
                                      </div>
                                    }
                                    actions={
                                      <div className="flex items-center gap-2">
                                        <p className="text-muted-foreground font-medium text-xs">
                                          {variant.file_size}
                                        </p>
                                        <ModelInfoHoverCard
                                          model={
                                            filteredModels[virtualItem.index]
                                          }
                                          variant={variant}
                                          defaultModelQuantizations={
                                            DEFAULT_MODEL_QUANTIZATIONS
                                          }
                                        />
                                        <ModelDownloadAction
                                          variant={variant}
                                          model={
                                            filteredModels[virtualItem.index]
                                          }
                                        />
                                      </div>
                                    }
                                  />
                                )
                              )}
                            </div>
                            )
                          })()}
                      </Card>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

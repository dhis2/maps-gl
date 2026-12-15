import bbox from '@turf/bbox'
import { Evented } from 'maplibre-gl'
import { v4 as uuidv4 } from 'uuid'
import { bufferSource } from '../utils/buffers.js'
import { filterVisibleIds, isSameIds, normalizeIds } from '../utils/core.js'
import { idFilter } from '../utils/filters.js'
import { featureCollection } from '../utils/geometry.js'
import {
    createHighlightOverlay,
    updateHighlightOverlay,
    removeHighlightOverlay,
    setHighlightOverlayVisibility,
} from '../utils/highlightOverlay.js'
import { addImages } from '../utils/images.js'
import { labelSource } from '../utils/labels.js'
import { setLayersOpacity, clearLayerOpacityCache } from '../utils/opacity.js'

const buildVisibleIdsFilter = (ids, baseFilter) => {
    if (!ids) {
        return baseFilter ?? null
    }

    const idsFilter = idFilter(ids)

    return baseFilter ? ['all', baseFilter, idsFilter] : idsFilter
}

class Layer extends Evented {
    constructor(options = {}) {
        super()
        this._id = uuidv4()

        this._source = {}
        this._layers = []
        this._features = []
        this._isVisible = true
        this._interactiveIds = []
        this._visibleIdsFilterExemptIds = new Set()
        this._overlayLayerIds = []
        this._hoverIds = []
        this._selectedIds = []
        this._visibleIds = null
        this._visibleIdSet = null
        this._highlightColor = undefined
        this._featuresIndexSource = null
        this._featuresByUid = null
        this._featuresById = null

        this.options = options

        if (options.data) {
            this.setFeatures(options.data)
        }
    }

    async addTo(map) {
        const { opacity, onClick, onRightClick, onMouseEnter, onMouseLeave } =
            this.options

        this._map = map

        const mapgl = map.getMapGL()
        const images = this.getImages()
        const source = this.getSource()
        const layers = this.getLayers()
        const beforeId = map.getBeforeLayerId()

        this.locale = mapgl._getUIString.bind(mapgl)

        if (images) {
            try {
                await addImages(mapgl, images)
            } catch (error) {
                this.onError(error)
            }
        }

        if (map.styleIsLoaded()) {
            Object.keys(source).forEach(id => {
                if (!mapgl.getSource(id)) {
                    mapgl.addSource(id, source[id])
                }
            })

            layers.forEach(layer => {
                if (!mapgl.getLayer(layer.id)) {
                    mapgl.addLayer(layer, beforeId)
                }
            })

            // Layers come back with their own filter, e.g. after a basemap switch
            if (this._visibleIds) {
                this._applyVisibleIds()
            }
        }

        if (map.styleIsLoaded()) {
            this._overlayLayerIds = createHighlightOverlay(map, {
                id: this.getId(),
                glLayers: layers,
                beforeId,
            })

            // Replays a highlight/selection recorded before the overlay existed
            if (this._hoverIds.length || this._selectedIds.length) {
                this._syncOverlay()
            }
        }

        if (!this.isVisible()) {
            this.setVisibility(false)
        }

        if (opacity !== undefined) {
            this.setOpacity(opacity)
        }

        if (onClick) {
            this.on('click', onClick)
        }

        if (onRightClick) {
            this.on('contextmenu', onRightClick)
        }

        if (onMouseEnter) {
            this.on('mouseenter', onMouseEnter)
        }

        if (onMouseLeave) {
            this.on('mouseleave', onMouseLeave)
        }

        this.onAdd()
    }

    removeFrom(map) {
        const mapgl = map.getMapGL()
        const source = this.getSource()
        const layers = this.getLayers()
        const { onClick, onRightClick, onMouseEnter, onMouseLeave } =
            this.options

        this.onRemove()

        if (mapgl) {
            clearLayerOpacityCache(mapgl, this.getId())

            if (map.styleIsLoaded()) {
                layers.forEach(layer => {
                    if (mapgl.getLayer(layer.id)) {
                        mapgl.removeLayer(layer.id)
                    }
                })

                Object.keys(source).forEach(id => {
                    if (mapgl.getSource(id)) {
                        mapgl.removeSource(id)
                    }
                })
            }

            removeHighlightOverlay(map, this.getId(), this._overlayLayerIds)
            this._overlayLayerIds = []
        }

        if (onClick) {
            this.off('click', onClick)
        }

        if (onRightClick) {
            this.off('contextmenu', onRightClick)
        }

        if (onMouseEnter) {
            this.off('mouseenter', onMouseEnter)
        }

        if (onMouseLeave) {
            this.off('mouseleave', onMouseLeave)
        }

        this._map = null
    }

    createSource() {
        const id = this.getId()
        const features = this.getFeatures()
        const { buffer, label, labelStyle } = this.options

        this.setSource(id, {
            type: 'geojson',
            data: featureCollection(features),
        })

        if (buffer) {
            this.setSource(
                `${id}-buffer`,
                bufferSource(features, buffer / 1000)
            )
        }

        if (label) {
            this.setSource(`${id}-label`, labelSource(features, labelStyle))
        }
    }

    setVisibility(isVisible) {
        if (this.isOnMap()) {
            const mapgl = this.getMapGL()
            const value = isVisible ? 'visible' : 'none'
            const layers = this.getLayers()

            if (mapgl && layers) {
                layers.forEach(layer => {
                    if (mapgl.getLayer(layer.id)) {
                        mapgl.setLayoutProperty(layer.id, 'visibility', value)
                    }
                })

                setHighlightOverlayVisibility(
                    this.getMap(),
                    this.getId(),
                    isVisible
                )
            }

            // isInteractive() depends on visibility, so the map's cached interactive ids go stale
            this.getMap()?.invalidateInteractiveLayerIds?.()
        }

        this._isVisible = isVisible
    }

    getId() {
        return this._id
    }

    getMap() {
        return this._map
    }

    getMapGL() {
        return this._map && this._map.getMapGL()
    }

    // Returns true if one of the layers are added to the map
    isOnMap() {
        const map = this.getMap()
        const mapgl = this.getMapGL()
        return Boolean(
            map &&
                map.styleIsLoaded() &&
                this._layers.find(l => mapgl.getLayer(l.id))
        )
    }

    isVisible() {
        return this._isVisible
    }

    isInteractive() {
        return Boolean(
            this._interactiveIds.length && this.isOnMap() && this.isVisible()
        )
    }

    setSource(id, source) {
        this._source[id] = source
    }

    getSource() {
        return this._source
    }

    getInteractiveIds() {
        return this.isInteractive() ? this._interactiveIds : []
    }

    addLayer(layer, layerOptions = {}) {
        const { isInteractive, opacityFactor, excludeFromVisibleIdsFilter } =
            layerOptions

        this._layers.push(layer)

        if (isInteractive) {
            this._interactiveIds.push(layer.id)
        }

        if (opacityFactor) {
            this._opacityFactor = opacityFactor
        }

        // e.g. a mask holding the hidden features, which a visible-ids filter would empty
        if (excludeFromVisibleIdsFilter) {
            this._visibleIdsFilterExemptIds.add(layer.id)
        }
    }

    getLayers() {
        return this._layers
    }

    hasLayerId(id) {
        return this.getLayers().some(layer => layer.id === id)
    }

    handlesMouseEnter() {
        return Boolean(this.listens('mouseenter'))
    }

    move() {
        const map = this.getMap()

        if (!map?.styleIsLoaded()) {
            return
        }

        const mapgl = this.getMapGL()
        const beforeId = map.getBeforeLayerId()

        this.getLayers().forEach(layer => {
            if (mapgl.getLayer(layer.id)) {
                mapgl.moveLayer(layer.id, beforeId)
            }
        })

        // Keeps the highlight overlay above the base layers
        this._overlayLayerIds.forEach(layerId => {
            mapgl.moveLayer(layerId, beforeId)
        })
    }

    getFeatures() {
        return this._features
    }

    // Returns the features with this uid, or else the feature with this numeric id
    getFeaturesById(id) {
        if (this._featuresIndexSource !== this._features) {
            this._featuresIndexSource = this._features
            this._featuresByUid = new Map()
            this._featuresById = new Map()
            this._features.forEach(f => {
                const uid = f.properties.id

                if (!this._featuresByUid.has(uid)) {
                    this._featuresByUid.set(uid, [])
                }
                this._featuresByUid.get(uid).push(f)
                this._featuresById.set(f.id, f)
            })
        }

        const features = this._featuresByUid.get(id) ?? [
            this._featuresById.get(id),
        ]

        return features
            .filter(Boolean)
            .map(feature => ({ ...feature, source: this.getId() }))
    }

    // Adds integer id for each feature (required by Feature State)
    setFeatures(data = []) {
        // MapLibre properties must be primitives; objects/arrays are not supported
        const sanitizeProps = (props = {}) =>
            Object.fromEntries(
                Object.entries(props)
                    .filter(
                        ([, v]) => v !== undefined && typeof v !== 'function'
                    )
                    .map(([k, v]) => {
                        if (
                            v === null ||
                            typeof v === 'string' ||
                            typeof v === 'number' ||
                            typeof v === 'boolean'
                        ) {
                            return [k, v]
                        }
                        try {
                            return [k, JSON.stringify(v)]
                        } catch {
                            return [k, String(v)]
                        }
                    })
            )
        this._features = data.map((f, i) => ({
            ...f,
            id: i + 1,
            properties: sanitizeProps(f.properties),
        }))
    }

    getImages() {
        return this._images
    }

    getType() {
        return this.options.type
    }

    setImages(images) {
        this._images = images || [
            ...new Set(
                this.getFeatures()
                    .filter(f => f.properties.iconUrl)
                    .map(f => f.properties.iconUrl)
            ),
        ]
    }

    setIndex(index = 0) {
        this.options.index = index

        const map = this.getMap()

        if (map) {
            map.orderOverlays()
        }
    }

    getIndex() {
        return this.options.index || 0
    }

    setOpacity(opacity) {
        const mapgl = this.getMapGL()
        const map = this.getMap()

        const opacityFactor =
            this._opacityFactor !== undefined ? this._opacityFactor : 1

        if (mapgl && map?.styleIsLoaded()) {
            setLayersOpacity(mapgl, this.getId(), opacity * opacityFactor)
        }

        this.options.opacity = opacity
    }

    getBounds() {
        const features = this.getFeatures()

        if (features.length) {
            const [x1, y1, x2, y2] = bbox(featureCollection(features))

            return [
                [x1, y1],
                [x2, y2],
            ]
        }
    }

    isMaxZoom() {
        const mapgl = this.getMapGL()
        return mapgl.getZoom() >= mapgl.getMaxZoom()
    }

    // Hover and selection share one highlight color (last caller wins)

    highlight(ids, color) {
        this._hoverIds = normalizeIds(ids)
        this._highlightColor = color
        this._syncOverlay()
    }

    select(ids, color) {
        this._selectedIds = normalizeIds(ids)
        this._highlightColor = color
        this._syncOverlay()
    }

    // null/undefined ids restore each layer's own filter
    setVisibleIds(ids) {
        if (isSameIds(ids, this._visibleIds)) {
            return
        }

        this._visibleIds = ids
        this._visibleIdSet = ids ? new Set(ids) : null
        this._applyVisibleIds()

        // A group sub-layer has none, and emptying the overlay the group filled makes it blink
        if (this._hoverIds.length || this._selectedIds.length) {
            this._syncOverlay()
        }
    }

    // Override if the layer can't be filtered by id
    _applyVisibleIds() {
        const mapgl = this.getMapGL()

        if (!mapgl) {
            return
        }

        this.getLayers().forEach(({ id, type, filter: baseFilter }) => {
            // Raster layers draw no features to filter
            if (
                type === 'raster' ||
                this._visibleIdsFilterExemptIds.has(id) ||
                !mapgl.getLayer(id)
            ) {
                return
            }
            // maps-gl builds this filter, and MapLibre's validation copies the whole style
            mapgl.setFilter(
                id,
                buildVisibleIdsFilter(this._visibleIds, baseFilter),
                { validate: false }
            )
        })
    }

    // Override if the layer hides features in other ways
    _getOverlayIds() {
        return filterVisibleIds(
            [...new Set([...this._hoverIds, ...this._selectedIds])],
            this._visibleIdSet
        )
    }

    // Syncs the highlight overlay with the currently visible hovered/selected ids
    _syncOverlay() {
        const map = this.getMap()

        if (!map) {
            return
        }

        const features = this._getOverlayIds().flatMap(id =>
            this.getFeaturesById(id)
        )

        updateHighlightOverlay(map, {
            id: this.getId(),
            features,
            color: this._highlightColor,
        })
    }

    // Override if needed in subclass
    filter() {}

    // Override if needed in subclass
    onAdd() {}

    // Override if needed in subclass
    onRemove() {}

    onLoad() {
        this.fire('load')

        if (this.options.onLoad) {
            this.options.onLoad()
        }
    }

    // "Normalise" event before passing back to app
    onClick = evt => this.fire('click', evt)

    // "Normalise" event before passing back to app
    onRightClick() {}

    onMouseMove(evt, feature) {
        const { label, hoverLabel } = this.options

        if (hoverLabel || label) {
            const { properties } = feature

            if (properties.cluster) {
                this._map.hideLabel()
                return
            }

            const content = (hoverLabel || label).replace(
                /\{ *([\w_-]+) *\}/g,
                (str, key) =>
                    properties[key] ??
                    (key === 'value' ? this.locale('Label.NoData') : '')
            )

            this._map.showLabel(content, evt.lngLat)
        } else {
            this._map.hideLabel()
        }
    }

    // Pass layer error to calling app if handler exists
    onError(error) {
        const { onError } = this.options

        if (onError) {
            onError(error)
        } else {
            console.error(error)
        }
    }
}

export default Layer

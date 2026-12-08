import { featureCollection } from './geometry.js'
import { iconHaloOpacity } from './style.js'

// Fill paint ignores hover, and a cloned fill would render twice
const CLONEABLE_TYPES = new Set(['circle', 'line'])

// Paint property that takes the highlight color, per cloned layer type
const COLOR_PROPERTY = { circle: 'circle-stroke-color', line: 'line-color' }

// Icon paint ignores hover, so a colored halo goes behind an icon clone
const ICON_HALO_RADIUS = 14
const ICON_HALO_BLUR = 0.6
const ICON_HALO_COLOR = '#333333'

// MapLibre 5's geojson-vt overflows the stack on large updateData() diffs (fixed in MapLibre 6)
const MAX_DIFF_SIZE = 10000

// WeakMap so mapgl instances are not prevented from being GC'd
const _overlays = new WeakMap()

const getOverlays = mapgl => {
    if (!_overlays.has(mapgl)) {
        _overlays.set(mapgl, new Map())
    }
    return _overlays.get(mapgl)
}

const resolveHover = value => {
    if (!Array.isArray(value)) {
        return value
    }
    if (value[0] === 'feature-state' && value[1] === 'hover') {
        return true
    }
    return value.map(resolveHover)
}

// Overlay features are all hovered, so clones draw that look without feature-state
const hoveredPaint = paint =>
    paint &&
    Object.fromEntries(
        Object.entries(paint).map(([key, value]) => [key, resolveHover(value)])
    )

const iconHighlightHalo = layer => ({
    id: `${layer.id}-highlight-halo`,
    type: 'circle',
    filter: layer.filter,
    paint: {
        'circle-color': ICON_HALO_COLOR,
        'circle-radius': ICON_HALO_RADIUS,
        'circle-blur': ICON_HALO_BLUR,
        'circle-opacity': iconHaloOpacity,
    },
})

// Text labels are also `type: 'symbol'` in maplibre-gl but have no icon-image
const isIconLayer = layer =>
    layer.type === 'symbol' && layer.layout?.['icon-image'] !== undefined

export const getOverlaySourceId = id => `${id}-highlight`

// Each clone with the paint property that takes the highlight color
const getClones = glLayers =>
    glLayers.flatMap(layer => {
        if (isIconLayer(layer)) {
            // Halo first, so the icon clone renders on top of it
            return [
                {
                    layer: iconHighlightHalo(layer),
                    colorProperty: 'circle-color',
                },
                { layer: { ...layer, id: `${layer.id}-highlight-icon` } },
            ]
        }

        if (CLONEABLE_TYPES.has(layer.type)) {
            return [
                {
                    layer: {
                        ...layer,
                        id: `${layer.id}-highlight`,
                        paint: hoveredPaint(layer.paint),
                    },
                    colorProperty: COLOR_PROPERTY[layer.type],
                },
            ]
        }

        return []
    })

// Holds only the hovered/selected features, drawn by clones above the base layers
export const createHighlightOverlay = (map, { id, glLayers, beforeId }) => {
    const clones = getClones(glLayers)

    // e.g. raster layers, which have nothing to highlight
    if (!clones.length) {
        return []
    }

    const mapgl = map.getMapGL()
    const sourceId = getOverlaySourceId(id)
    const source = mapgl.getSource(sourceId)

    if (source) {
        source.setData(featureCollection())
    } else {
        mapgl.addSource(sourceId, {
            type: 'geojson',
            data: featureCollection(),
        })
    }

    // Hidden while empty, since a visible layer makes MapLibre load its source's tiles
    clones.forEach(({ layer }) => {
        if (mapgl.getLayer(layer.id)) {
            mapgl.setLayoutProperty(layer.id, 'visibility', 'none')
        } else {
            mapgl.addLayer(
                {
                    ...layer,
                    source: sourceId,
                    layout: { ...layer.layout, visibility: 'none' },
                },
                beforeId
            )
        }
    })

    const overlayLayerIds = clones.map(({ layer }) => layer.id)
    const colorPaint = clones
        .filter(({ colorProperty }) => colorProperty)
        .map(({ layer, colorProperty }) => ({
            layerId: layer.id,
            property: colorProperty,
            value: layer.paint?.[colorProperty],
        }))

    getOverlays(mapgl).set(sourceId, {
        featureIds: new Set(),
        color: undefined,
        colorPaint,
        layerIds: overlayLayerIds,
        isLayerVisible: true,
        isShown: false,
    })

    return overlayLayerIds
}

const showWhenNeeded = (mapgl, overlay) => {
    const isShown = overlay.isLayerVisible && overlay.featureIds.size > 0

    if (isShown !== overlay.isShown) {
        overlay.layerIds.forEach(layerId => {
            if (mapgl.getLayer(layerId)) {
                mapgl.setLayoutProperty(
                    layerId,
                    'visibility',
                    isShown ? 'visible' : 'none'
                )
            }
        })
        overlay.isShown = isShown
    }
}

export const setHighlightOverlayVisibility = (map, id, isVisible) => {
    const mapgl = map.getMapGL()
    const overlay = getOverlays(mapgl).get(getOverlaySourceId(id))

    if (overlay) {
        overlay.isLayerVisible = isVisible
        showWhenNeeded(mapgl, overlay)
    }
}

// Sends only the features added or removed since the last update
export const updateHighlightOverlay = (map, { id, features, color }) => {
    const mapgl = map.getMapGL()
    const sourceId = getOverlaySourceId(id)
    const source = mapgl.getSource(sourceId)
    const overlay = getOverlays(mapgl).get(sourceId)

    if (!source || !overlay) {
        return
    }

    const featureIds = new Set(features.map(feature => feature.id))
    const add = features.filter(feature => !overlay.featureIds.has(feature.id))
    const remove = [...overlay.featureIds].filter(
        featureId => !featureIds.has(featureId)
    )

    if (add.length || remove.length) {
        if (add.length + remove.length > MAX_DIFF_SIZE) {
            source.setData(featureCollection(features))
        } else {
            source.updateData({ add, remove })
        }
        overlay.featureIds = featureIds
        showWhenNeeded(mapgl, overlay)
    }

    if (color !== overlay.color) {
        overlay.colorPaint.forEach(({ layerId, property, value }) =>
            mapgl.setPaintProperty(layerId, property, color ?? value)
        )
        overlay.color = color
    }
}

export const removeHighlightOverlay = (map, id, overlayLayerIds = []) => {
    const mapgl = map.getMapGL()
    const sourceId = getOverlaySourceId(id)

    if (!mapgl) {
        return
    }

    // The registry isn't part of the style, so it is cleared while a style loads too
    getOverlays(mapgl).delete(sourceId)

    if (!map.styleIsLoaded()) {
        return
    }

    overlayLayerIds.forEach(layerId => {
        if (mapgl.getLayer(layerId)) {
            mapgl.removeLayer(layerId)
        }
    })

    if (mapgl.getSource(sourceId)) {
        mapgl.removeSource(sourceId)
    }
}

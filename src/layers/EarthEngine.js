import getEarthEngineWorker from '../earthengine/index.js'
import { getBufferGeometry } from '../utils/buffers.js'
import { filterVisibleIds, setTemplate } from '../utils/core.js'
import { defaultOptions, getWorkerOptions } from '../utils/earthengine.js'
import { isPoint, featureCollection } from '../utils/geometry.js'
import { polygonLayer, outlineLayer, pointLayer } from '../utils/layers.js'
import { setPrecision } from '../utils/numbers.js'
import { maskOpacity, noDataColor } from '../utils/style.js'
import Layer from './Layer.js'

class EarthEngine extends Layer {
    constructor(options) {
        super({
            ...defaultOptions,
            ...options,
        })
    }

    addTo = map =>
        new Promise((resolve, reject) => {
            this._map = map

            // Identifies this call, so a call superseded by a later
            // addTo()/removeFrom() doesn't add the layer back after it
            const addId = (this._addId = (this._addId || 0) + 1)

            if (map.styleIsLoaded()) {
                this._isLoading = true
                this.getWorkerInstance()
                    .then(async worker => {
                        this.worker = worker

                        if (!this._tileUrl) {
                            this._tileUrl = await worker.getTileUrl()
                        }

                        if (this._addId === addId) {
                            // The source follows the current org unit filter, the layers never change
                            this.createSource()
                            if (!this.getLayers().length) {
                                this.createLayers()
                            }
                            super.addTo(map)
                            this.onLoad()
                            this._updateMask()

                            this._isLoading = false

                            const { preload, data } = this.options

                            // Get aggregations if not plugin (preload=false) and org units
                            // are passed (data not undefined)
                            if (preload && data) {
                                this.getAggregations()
                            }
                        }

                        resolve()
                    })
                    .catch(error => {
                        this._isLoading = false
                        reject(error)
                    })
            } else {
                resolve()
            }
        })

    removeFrom(map) {
        this._addId = (this._addId || 0) + 1
        super.removeFrom(map)
    }

    // Returns promise resolving a new worker instance
    getWorkerInstance() {
        if (!this._workerPromise) {
            this._workerPromise = new Promise((resolve, reject) =>
                getEarthEngineWorker(this.options.getAuthToken)
                    .then(EarthEngineWorker => {
                        new EarthEngineWorker(
                            getWorkerOptions(this.options)
                        ).then(resolve)
                    })
                    .catch(reject)
            )
        }
        return this._workerPromise
    }

    // Create layer source for raster tiles and org unit features
    createSource() {
        const id = this.getId()

        this.setSource(`${id}-raster`, {
            type: 'raster',
            tileSize: 256,
            tiles: [this._tileUrl],
        })

        if (this.options.data) {
            this.setSource(id, {
                type: 'geojson',
                data: featureCollection(this.getFilteredFeatures()),
            })

            this.setSource(`${id}-mask`, {
                type: 'geojson',
                data: featureCollection([]),
            })
            this._maskIds = []
        }
    }

    // Create layers for raster tiles and org unit features
    createLayers() {
        const id = this.getId()
        const source = id
        const isInteractive = true

        this.addLayer({
            id: `${id}-raster`,
            type: 'raster',
            source: `${id}-raster`,
        })

        if (this.options.data) {
            this.addLayer(
                {
                    id: `${id}-mask`,
                    type: 'fill',
                    source: `${id}-mask`,
                    paint: {
                        'fill-color': noDataColor,
                        'fill-opacity': maskOpacity,
                    },
                },
                { excludeFromVisibleIdsFilter: true }
            )
            this.addLayer(polygonLayer({ id, source, opacity: 0.9 }), {
                isInteractive,
            })
            this.addLayer(outlineLayer({ id, source }))
            this.addLayer(
                pointLayer({
                    id,
                    source: `${id}-points`,
                    radius: 2,
                    color: '#333',
                })
            )
        }
    }

    setFeatures(data = []) {
        // Set layer source for org unit point (facilities)
        this.setSource(`${this.getId()}-points`, {
            type: 'geojson',
            data: featureCollection(data.filter(isPoint)),
        })

        // Create buffer around org unit points
        super.setFeatures(data.map(this.createBuffer.bind(this)))
    }

    // Transform point feature to buffer polygon
    createBuffer(feature) {
        const { buffer } = this.options

        return buffer && feature.geometry.type === 'Point'
            ? {
                  ...feature,
                  geometry: getBufferGeometry(feature, buffer / 1000),
              }
            : feature
    }

    // Returns value at at position
    getValue = async lnglat => {
        const { band, style } = this.options
        const data = await this.worker.getValue(lnglat)
        const value = data[band] || Object.values(data)[0]

        // Used for landcover
        const item = Array.isArray(style) && style.find(i => i.value === value)

        return item ? item.name : value
    }

    // TODO: Move popup handling to the maps app
    showValue = (latlng, precision) =>
        this.getValue(latlng).then(value => {
            const { lng, lat } = latlng
            const options = this.options
            let content

            if (value === null) {
                content = setTemplate(options.nullPopup, options)
            } else {
                content = setTemplate(options.popup, {
                    ...options,
                    value:
                        typeof value === 'number'
                            ? setPrecision(value, precision)
                            : value,
                })
            }

            this._map.openPopup(document.createTextNode(content), [lng, lat])
        })

    // Returns a promise that resolves to aggregation values
    getAggregations = () => {
        if (!this._aggregationsPromise) {
            this._aggregationsPromise = this.worker.getAggregations()
        }
        return this._aggregationsPromise
    }

    // Set the layer opacity
    setOpacity(opacity) {
        super.setOpacity(opacity)

        const id = this.getId()
        const layerId = `${id}-polygon`
        const mapgl = this.getMapGL()
        const map = this.getMap()

        if (mapgl && map?.styleIsLoaded() && mapgl.getLayer(layerId)) {
            // Clickable polygon layer should always be transparent
            mapgl.setPaintProperty(layerId, 'fill-opacity', 0)
        }
    }

    // Returns filtered features based on string ids
    getFilteredFeatures() {
        const features = this.getFeatures()
        const ids = this._filteredFeatureIds

        return Array.isArray(ids)
            ? features.filter(f => ids.includes(f.properties.id))
            : features
    }

    // Filter the org units features shown
    filter(ids) {
        this._filteredFeatureIds = ids
        this._filteredIdSet = Array.isArray(ids) ? new Set(ids) : null

        const source = this.getMapGL().getSource(this.getId())

        if (source) {
            source.setData(featureCollection(this.getFilteredFeatures()))
        }

        this._updateMask()
        this._syncOverlay()
    }

    // Org units hidden by filter() lose their highlight too
    _getOverlayIds() {
        return filterVisibleIds(super._getOverlayIds(), this._filteredIdSet)
    }

    _applyVisibleIds() {
        super._applyVisibleIds()
        this._updateMask()
    }

    _updateMask() {
        const mapgl = this.getMapGL()
        const maskSource = mapgl?.getSource(`${this.getId()}-mask`)

        if (!maskSource) {
            return
        }

        const filteredIds = this._filteredFeatureIds
        const filteredIdSet = Array.isArray(filteredIds)
            ? new Set(filteredIds)
            : null
        const visibleIdSet = this._visibleIdSet

        const hidden = this.getFeatures().filter(feature => {
            const id = feature.properties.id
            const passesFilter = !filteredIdSet || filteredIdSet.has(id)
            const passesVisible = !visibleIdSet || visibleIdSet.has(id)

            return !(passesFilter && passesVisible)
        })
        const hiddenIds = hidden.map(feature => feature.id)
        const isUnchanged =
            hiddenIds.length === this._maskIds?.length &&
            hiddenIds.every((id, index) => id === this._maskIds[index])

        // Org unit boundaries are heavy to send to the map again
        if (isUnchanged) {
            return
        }

        this._maskIds = hiddenIds
        maskSource.setData(featureCollection(hidden))
    }
}

export default EarthEngine

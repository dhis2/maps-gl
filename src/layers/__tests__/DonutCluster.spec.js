/* global globalThis, mockMap, mockMapGL */
import DonutCluster from '../DonutCluster.js'

jest.mock('../../utils/highlightOverlay.js')

jest.mock('../DonutMarker.js', () => ({
    __esModule: true,
    default: class FakeDonutMarker {
        constructor(segments, options) {
            this.segments = segments
            this.label = options.label
            this.element = globalThis.document.createElement('div')
            this.remove = jest.fn()
        }
        setLngLat(lngLat) {
            this.lngLat = lngLat
        }
        getLngLat() {
            return this.lngLat
        }
        getElement() {
            return this.element
        }
        on() {}
        addTo() {}
    },
}))

const clusterFeature = (coordinates, count) => ({
    geometry: { type: 'Point', coordinates },
    properties: {
        cluster: true,
        cluster_id: 34,
        point_count: count,
        point_count_abbreviated: count,
        g0: count,
    },
})

const data = [
    {
        type: 'Feature',
        properties: { id: 'a', colorGroup: 0 },
        geometry: { type: 'Point', coordinates: [0, 0] },
    },
    {
        type: 'Feature',
        properties: { id: 'b', colorGroup: 0 },
        geometry: { type: 'Point', coordinates: [1, 1] },
    },
]

describe('DonutCluster', () => {
    beforeEach(() => {
        jest.resetAllMocks()
        mockMapGL.getStyle.mockReturnValue({ layers: [] })
        mockMapGL.querySourceFeatures = jest.fn(() => [])
    })

    it('Should drop its markers when setVisibleIds() re-sends the data, since cluster ids then pass to other clusters', () => {
        const cluster = new DonutCluster({ data, groups: [{ color: '#f00' }] })
        mockMapGL.getSource.mockReturnValue({ setData: jest.fn() })
        cluster.addTo(mockMap)

        const marker = { remove: jest.fn() }
        cluster.clusters = { 34: marker }
        cluster.clustersOnScreen = { 34: marker }

        cluster.setVisibleIds(['b'])

        expect(marker.remove).toHaveBeenCalled()
        expect(cluster.clusters).toEqual({})
        expect(cluster.clustersOnScreen).toEqual({})
    })

    describe('updateClusters', () => {
        beforeEach(() => jest.useFakeTimers())
        afterEach(() => jest.useRealTimers())

        const showClusters = (cluster, features) => {
            mockMapGL.querySourceFeatures.mockReturnValue(features)
            jest.advanceTimersByTime(200)
            cluster.updateClusters()
            return cluster.clustersOnScreen[34]
        }

        it('Should keep the donut of a cluster that is unchanged', () => {
            const cluster = new DonutCluster({
                data,
                groups: [{ color: '#f00' }],
            })
            cluster.addTo(mockMap)

            const before = showClusters(cluster, [clusterFeature([0, 0], 2)])
            const after = showClusters(cluster, [clusterFeature([0, 0], 2)])

            expect(after).toBe(before)
            expect(before.remove).not.toHaveBeenCalled()
        })

        it('Should rebuild the donut when its cluster id passes to a cluster at another position or with other counts', () => {
            const cluster = new DonutCluster({
                data,
                groups: [{ color: '#f00' }],
            })
            cluster.addTo(mockMap)

            const before = showClusters(cluster, [clusterFeature([0, 0], 2)])
            const after = showClusters(cluster, [clusterFeature([1, 1], 3)])

            expect(before.remove).toHaveBeenCalled()
            expect(after.getLngLat()).toEqual([1, 1])
            expect(after.label).toBe(3)
            expect(after.segments[0].count).toBe(3)
        })
    })
})

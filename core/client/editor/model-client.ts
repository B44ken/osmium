import { EmbeddedViewer, RGBColor, RGBAColor } from 'online-3d-viewer'

const params = new URLSearchParams(location.search)
const path = params.get('path')
const source = path
    ? `/model-file/${encodeURIComponent(path.split('/').at(-1)!)}?${new URLSearchParams({ path })}`
    : params.get('url')!
document.title = (path ?? new URL(source).pathname).split('/').at(-1)!

const parent = document.getElementById('model')!
const fit = document.getElementById('fit') as HTMLButtonElement
const viewer = new EmbeddedViewer(parent, {
    backgroundColor: new RGBAColor(0, 0, 0, 0),
    defaultColor: new RGBColor(200, 200, 200),
    onModelLoaded() { fit.disabled = false; parent.dataset.state = 'loaded' },
    onModelLoadFailed() { parent.dataset.state = 'failed' },
})
fit.onclick = () => {
    const view = viewer.GetViewer()
    view.FitSphereToWindow(view.GetBoundingSphere(() => true), true)
}
viewer.LoadModelFromUrlList([source])
window.addEventListener('pagehide', () => viewer.Destroy())

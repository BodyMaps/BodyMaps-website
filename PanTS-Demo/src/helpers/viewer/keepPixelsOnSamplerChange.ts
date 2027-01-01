import macro from "@kitware/vtk.js/macros";
// Not in the package's export list, so reached by path; it is the same module the volumes are built from.
import streamingTexture from "../../../node_modules/@cornerstonejs/core/dist/esm/RenderingEngine/vtkClasses/vtkStreamingOpenGLTexture";

// Settings that only say how pixels are sampled. vtk.js applies them on the next bind once the object is "modified".
const SAMPLER_SETTERS = ["setOglNorm16Ext", "setMinificationFilter", "setMagnificationFilter"] as const;

type Texture = Record<string, (value?: unknown) => unknown>;
type Factory = { extend: (publicAPI: object, model: object, initialValues?: object) => void; newInstance: unknown };

/**
 * Cornerstone treats any change to a volume texture as new pixels and sends every slice to the graphics card again.
 * The three 2D views each set the sampling filter, so opening a 768 x 768 x 774 scan uploaded its mask three times.
 * A sampling change now marks one slice, which is enough to have the setting applied.
 *
 * vtk.js freezes its objects once built, so this is done while each texture is being made.
 */
export function keepPixelsOnSamplerChange(factory: Factory = streamingTexture as unknown as Factory) {
	factory.newInstance = macro.newInstance((publicAPI: object, model: object, initialValues?: object) => {
		factory.extend(publicAPI, model, initialValues);
		const texture = publicAPI as Texture;
		const pixelsChanged = texture.modified;
		let sampling = false;
		texture.modified = () => (sampling ? texture.setUpdatedFrame(0) : pixelsChanged());
		for (const name of SAMPLER_SETTERS) {
			const set = texture[name];
			texture[name] = (value) => {
				sampling = true;
				try {
					return set(value);
				} finally {
					sampling = false;
				}
			};
		}
	}, "vtkStreamingOpenGLTexture");
}

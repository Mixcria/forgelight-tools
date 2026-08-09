// -----------------------------------------------------------------------------
// DROP-IN. Copy this file to:  Assets/Editor/Zone/TerrainLayerBuilder.cs
//
// It lives outside the Unity project on purpose: an Editor script that fails to
// compile takes down script compilation for the whole project, so these are
// staged and copied in deliberately rather than dropped into Assets/.
// Copying it in is all that is required; Unity generates the .meta itself.
// -----------------------------------------------------------------------------

using System.Collections.Generic;
using System.IO;
using UnityEditor;
using UnityEngine;

namespace Noth1z1.EditorTools.Zone
{
    /// <summary>
    /// Imports the extracted ground material and puts it on every terrain, so the
    /// ground stops rendering as an untextured checkerboard.
    ///
    /// The terrains share URP's stock TerrainLit.mat out of the package cache,
    /// whose every texture slot is null, and the project has no TerrainLayer
    /// assets at all — so there is nothing for the shader to sample and the
    /// fallback is what shows. A TerrainLayer is the thing that supplies terrain
    /// textures; the material is only the shader that reads them.
    ///
    /// ---------------------------------------------------------------------
    /// One layer, which is not what the map was authored with
    ///
    /// H1Z1 splats its terrain: every CNK0 tile carries a 4-5 byte layerTextures
    /// array, so the ground is blended from several materials per tile. Neither
    /// the index-to-name mapping nor the blend weights are decoded yet, and
    /// parse-cnk.js's LOD schema — where a weight or baked map would live — does
    /// not currently parse an H1Z1 chunk at all. So this covers the world evenly
    /// in the one ground material identifiable by name, terrain_dirt.
    ///
    /// The result is honest rather than finished: correct texture, uniform
    /// application, no roads and no variation. It is a step toward the authored
    /// ground, not a substitute for it.
    ///
    /// ---------------------------------------------------------------------
    /// Assigns to the TerrainData assets, not to the scene
    ///
    /// All 25 terrains reference their TerrainData by GUID, so writing the layer
    /// into the assets reaches every one of them without opening, dirtying or
    /// saving a scene — which matters when the scene in question is 1.4MB and
    /// holds 490 spawned props. It also means the result is independent of which
    /// scene happens to be open when this runs.
    ///
    /// Idempotent: a terrain already carrying exactly this layer is skipped, and
    /// the textures and the layer asset are updated in place rather than
    /// recreated, so GUIDs survive and nothing that references them breaks.
    /// </summary>
    public static class TerrainLayerBuilder
    {
        /// <summary>Where extract-terrain-textures.js writes.</summary>
        private static string SourceDirectory => ForgeLightPaths.Combine("terrain-textures");

        private const string TextureRoot = "Assets/H1Z1/Textures";
        private const string LayerRoot = "Assets/H1Z1/Terrain/Layers";
        private const string LayerPath = LayerRoot + "/TerrainDirt.terrainlayer";

        private const string DiffuseFile = "terrain_dirt_C.png";
        private const string NormalFile = "terrain_dirt_N.png";

        /// <summary>
        /// Metres of world per texture repeat. At 512px this is ~64px/m, which is
        /// dense enough to read as ground up close without the repeat becoming
        /// obvious at a distance. Purely a look decision — change it freely.
        /// </summary>
        private const float TileSizeMetres = 8f;

        /// <summary>
        /// Whether the normal map carries the DXT5nm swizzle (X in alpha) rather
        /// than a conventional RGB layout.
        ///
        /// True, but by a narrower margin than for the prop normals, so it is a
        /// constant rather than an assumption buried in the code. Measured over
        /// terrain_dirt_N: reading (alpha, green) as a unit pair fits 100.0% of
        /// texels and reading (R,G,B) as a normal fits 99.4%, so DXT5nm wins and
        /// matches all 935 prop normals in the corpus. What makes it less
        /// clear-cut here is red: in the prop maps red is pinned at 255 and
        /// plainly unused, whereas here it varies (mean 122, sd 16.9) almost
        /// exactly as green does, which is what a conventional X channel looks
        /// like. If the lighting comes out inverted or oddly flat, set this false
        /// — that reads X from red instead, and is the whole fix.
        /// </summary>
        private const bool NormalIsDxt5nm = true;

        [MenuItem("Noth1z1/Terrain/Build And Assign Ground Layer")]
        public static void BuildAndAssign()
        {
            string diffuseSource = Path.Combine(SourceDirectory, DiffuseFile);
            string normalSource = Path.Combine(SourceDirectory, NormalFile);

            if (!File.Exists(diffuseSource) || !File.Exists(normalSource))
            {
                Debug.LogError(
                    $"[TerrainLayer] Missing source textures under {SourceDirectory}. " +
                    "Run: node extract-terrain-textures.js");
                return;
            }

            EnsureFolder(TextureRoot);
            EnsureFolder(LayerRoot);

            Texture2D diffuse = ImportTexture(diffuseSource, sRgb: true, normalMap: false);
            Texture2D normal = ImportTexture(normalSource, sRgb: false, normalMap: true);

            if (diffuse == null)
            {
                Debug.LogError("[TerrainLayer] Diffuse failed to import; nothing was assigned.");
                return;
            }

            TerrainLayer layer = BuildLayer(diffuse, normal);

            int assigned = 0, alreadyCorrect = 0;
            var scanned = new List<string>();

            foreach (string guid in AssetDatabase.FindAssets("t:TerrainData"))
            {
                string path = AssetDatabase.GUIDToAssetPath(guid);
                var data = AssetDatabase.LoadAssetAtPath<TerrainData>(path);
                if (data == null)
                    continue;

                scanned.Add(Path.GetFileNameWithoutExtension(path));

                TerrainLayer[] existing = data.terrainLayers;
                if (existing != null && existing.Length == 1 && existing[0] == layer)
                {
                    alreadyCorrect++;
                    continue;
                }

                // Replaces whatever was there. With a single layer Unity gives it
                // full weight across the whole alphamap, so no splat painting is
                // needed to make it show.
                data.terrainLayers = new[] { layer };
                EditorUtility.SetDirty(data);
                assigned++;
            }

            AssetDatabase.SaveAssets();

            if (scanned.Count == 0)
            {
                Debug.LogWarning("[TerrainLayer] No TerrainData assets found in the project.");
                return;
            }

            Debug.Log(
                $"[TerrainLayer] {scanned.Count} TerrainData asset(s): {assigned} assigned, " +
                $"{alreadyCorrect} already correct. Layer at {LayerPath}, " +
                $"tiling every {TileSizeMetres}m" +
                (normal == null ? " (no normal map — diffuse only)" : string.Empty) + ".");
        }

        /// <summary>
        /// Creates or updates the TerrainLayer asset, in place so its GUID holds.
        /// </summary>
        private static TerrainLayer BuildLayer(Texture2D diffuse, Texture2D normal)
        {
            TerrainLayer layer = AssetDatabase.LoadAssetAtPath<TerrainLayer>(LayerPath);
            bool fresh = layer == null;

            if (fresh)
                layer = new TerrainLayer();

            layer.diffuseTexture = diffuse;
            layer.normalMapTexture = normal;
            layer.tileSize = new Vector2(TileSizeMetres, TileSizeMetres);
            layer.tileOffset = Vector2.zero;
            layer.normalScale = 1f;

            /* Ground is dielectric and rough. The extracted terrain_dirt_S is
             * deliberately not bound: a TerrainLayer mask map packs metallic, AO,
             * height and smoothness into its four channels, which is not what a
             * ForgeLight _S map holds, so binding it would feed the shader four
             * wrong values rather than one right one. It compresses to 2KB at
             * 512x512, so there is almost no variation in it to lose. */
            layer.metallic = 0f;
            layer.smoothness = 0.05f;
            layer.specular = Color.black;
            layer.maskMapTexture = null;

            if (fresh)
                AssetDatabase.CreateAsset(layer, LayerPath);
            else
                EditorUtility.SetDirty(layer);

            return layer;
        }

        /// <summary>
        /// Copies a PNG into the project and sets its importer, reusing what is
        /// already there when the source has not changed.
        ///
        /// This duplicates the DXT5nm handling in ZoneMaterialLibrary rather than
        /// calling it, because that method is private and the project could not be
        /// edited when this was written. Worth factoring into one shared importer
        /// when convenient — two copies of a swizzle correction is exactly the
        /// kind of thing that drifts.
        /// </summary>
        private static Texture2D ImportTexture(string sourcePath, bool sRgb, bool normalMap)
        {
            string destination = $"{TextureRoot}/{Path.GetFileName(sourcePath)}";
            string absolute = Path.GetFullPath(destination);
            var source = new FileInfo(sourcePath);

            bool current = File.Exists(absolute) &&
                           File.GetLastWriteTimeUtc(absolute) >= source.LastWriteTimeUtc;

            if (!current)
            {
                if (normalMap && NormalIsDxt5nm)
                {
                    if (!WriteUnswizzledNormal(sourcePath, absolute))
                        return null;
                }
                else
                {
                    File.Copy(sourcePath, absolute, true);
                }

                AssetDatabase.ImportAsset(destination, ImportAssetOptions.ForceUpdate);
            }

            var importer = AssetImporter.GetAtPath(destination) as TextureImporter;
            if (importer != null)
            {
                TextureImporterType wanted = normalMap
                    ? TextureImporterType.NormalMap
                    : TextureImporterType.Default;

                bool changed = false;
                if (importer.textureType != wanted) { importer.textureType = wanted; changed = true; }
                if (importer.sRGBTexture != sRgb) { importer.sRGBTexture = sRgb; changed = true; }

                // Ground tiles, so the sampler has to wrap or the repeat shows a
                // seam at every tile edge.
                if (importer.wrapMode != TextureWrapMode.Repeat)
                {
                    importer.wrapMode = TextureWrapMode.Repeat;
                    changed = true;
                }

                if (changed)
                    importer.SaveAndReimport();
            }

            return AssetDatabase.LoadAssetAtPath<Texture2D>(destination);
        }

        /// <summary>
        /// Rewrites a DXT5nm-swizzled PNG as a conventional tangent-space normal
        /// map: X out of alpha, Y out of green, Z reconstructed from the two.
        /// </summary>
        private static bool WriteUnswizzledNormal(string sourcePath, string destinationAbsolute)
        {
            var texture = new Texture2D(2, 2, TextureFormat.RGBA32, false, true);
            try
            {
                if (!texture.LoadImage(File.ReadAllBytes(sourcePath), false))
                {
                    Debug.LogWarning($"[TerrainLayer] Could not decode {Path.GetFileName(sourcePath)}.");
                    return false;
                }

                Color32[] pixels = texture.GetPixels32();
                for (int i = 0; i < pixels.Length; i++)
                {
                    Color32 p = pixels[i];

                    float x = p.a / 255f * 2f - 1f;
                    float y = p.g / 255f * 2f - 1f;

                    // Positive root: tangent-space normals face out of the
                    // surface. Clamped because compression can push x²+y² just
                    // past 1, and the square root would go imaginary.
                    float z = Mathf.Sqrt(Mathf.Clamp01(1f - x * x - y * y));

                    pixels[i] = new Color32(
                        (byte)Mathf.RoundToInt((x * 0.5f + 0.5f) * 255f),
                        (byte)Mathf.RoundToInt((y * 0.5f + 0.5f) * 255f),
                        (byte)Mathf.RoundToInt((z * 0.5f + 0.5f) * 255f),
                        255);
                }

                texture.SetPixels32(pixels);
                texture.Apply(false, false);
                File.WriteAllBytes(destinationAbsolute, texture.EncodeToPNG());
                return true;
            }
            finally
            {
                Object.DestroyImmediate(texture);
            }
        }

        /// <summary>
        /// Creates a project folder and every missing parent, through
        /// AssetDatabase so Unity authors the .meta files itself.
        /// </summary>
        private static void EnsureFolder(string folder)
        {
            if (AssetDatabase.IsValidFolder(folder))
                return;

            string[] parts = folder.Split('/');
            string path = parts[0];

            for (int i = 1; i < parts.Length; i++)
            {
                string next = path + "/" + parts[i];
                if (!AssetDatabase.IsValidFolder(next))
                    AssetDatabase.CreateFolder(path, parts[i]);

                path = next;
            }
        }
    }
}

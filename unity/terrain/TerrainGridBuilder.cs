using System.Collections.Generic;
using System.IO;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.SceneManagement;

// Namespace is Noth1z1.EditorTools, not Noth1z1.EditorTools.Terrain, even though
// the file lives in Assets/Editor/Terrain/ where the Zone tools would suggest a
// matching segment. A namespace segment named Terrain shadows UnityEngine.Terrain
// for every unqualified use inside it, which turns the most-used type in this file
// into a compile error that reads like a missing using directive.
//
// System is deliberately not imported either: it would make the bare name Object
// ambiguous between System.Object and UnityEngine.Object (CS0104) at the
// FindObjectsByType call below. [System.Serializable] is spelled out instead.
namespace Noth1z1.EditorTools
{
    /// <summary>
    /// Builds the H1Z1 Z2 terrain into the open scene from the heightmaps and
    /// placement data produced by the extraction pipeline, under the ForgeLight
    /// data root (see ForgeLightPaths).
    ///
    /// CLAUDE.md forbids hand-editing .unity YAML, so the 25-terrain grid is
    /// constructed in code. Re-running is the supported way to update it: every
    /// terrain in the scene is removed and every generated TerrainData asset is
    /// deleted before anything is created, so a second run leaves the same result
    /// as the first rather than a doubled grid.
    ///
    /// Nothing here is hardcoded to 25 tiles or to 2048 m. The shape of the grid,
    /// the terrain dimensions and the world positions all come from
    /// placement.json; this script's job is to apply them and then prove they took.
    /// </summary>
    public static class TerrainGridBuilder
    {
        /// <summary>
        /// Written by cnk-terrain-grid.js alongside the .raw files it describes.
        /// The .raw paths in it are relative to this file's own folder, so the
        /// pair can be moved together.
        /// </summary>
        private static string PlacementPath => ForgeLightPaths.Combine("terrain", "placement.json");

        /// <summary>Where generated TerrainData assets are written. Owned by this script.</summary>
        private const string DataFolder = "Assets/H1Z1/Terrain";

        /// <summary>Prefix for generated assets, so cleanup can be scoped to our own output.</summary>
        private const string AssetPrefix = "Z2_terrain_";

        /// <summary>Parent for the generated terrains, kept at identity so local == world.</summary>
        private const string RootName = "Z2 Terrain Grid";

        /// <summary>
        /// Shared by all tiles. Auto Connect only stitches terrains that agree on
        /// this, so it being one constant is the point of it.
        /// </summary>
        private const int GroupingId = 100;

        /// <summary>
        /// Row order of the .raw relative to Unity's heightmap indexing. The files
        /// are written with row 0 at minimum world Z, which is also where Unity's
        /// heights[0, x] sits, so no flip is needed and this stays false.
        ///
        /// It is a constant rather than an assumption because the two conventions
        /// are indistinguishable on a symmetric heightmap: if a rebuilt grid ever
        /// comes out mirrored north/south against the same file imported through
        /// Terrain > Import Raw, flip this instead of re-exporting.
        /// </summary>
        private const bool FlipVertically = false;

        /// <summary>Unity's own limits on heightmap resolution: 2^n + 1, capped at 4097.</summary>
        private static readonly int[] ValidResolutions = { 33, 65, 129, 257, 513, 1025, 2049, 4097 };

        // JsonUtility assigns these by reflection, which the compiler cannot see,
        // so every field below draws CS0649 "never assigned". Scoped to the two DTOs
        // rather than the file, so a genuinely unassigned field elsewhere still warns.
#pragma warning disable 0649

        [System.Serializable]
        private class Placement
        {
            public int resolution;
            public string byteOrder;
            public int depthBits;
            public float terrainWidth;
            public float terrainLength;
            public float terrainHeight;
            public TerrainPlacement[] terrains;
        }

        [System.Serializable]
        private class TerrainPlacement
        {
            public string file;
            public int gridX;
            public int gridY;
            public float posX;
            public float posY;
            public float posZ;
        }

#pragma warning restore 0649

        [MenuItem("Noth1z1/Build Terrain Grid")]
        public static void Build()
        {
            // Matches NetTestSceneBuilder: the save prompt is a modal dialog, so it
            // can only be asked of a human. Under -executeMethod there is nobody to
            // ask and no unsaved GUI work to lose.
            if (!Application.isBatchMode && !EditorSceneManager.SaveCurrentModifiedScenesIfUserWantsTo())
                return;

            Placement placement = LoadPlacement();
            if (placement == null)
                return;

            Scene scene = SceneManager.GetActiveScene();
            int removed = RemoveExistingTerrains(scene);
            int purged = PurgeGeneratedAssets();
            EnsureDataFolder();

            GameObject root = new GameObject(RootName);
            root.transform.SetPositionAndRotation(Vector3.zero, Quaternion.identity);
            root.transform.localScale = Vector3.one;
            Undo.RegisterCreatedObjectUndo(root, "Build Terrain Grid");

            string rawFolder = Path.GetDirectoryName(PlacementPath);
            var size = new Vector3(placement.terrainWidth, placement.terrainHeight, placement.terrainLength);

            int built = 0;
            try
            {
                for (int i = 0; i < placement.terrains.Length; i++)
                {
                    TerrainPlacement entry = placement.terrains[i];

                    if (!Application.isBatchMode)
                    {
                        EditorUtility.DisplayProgressBar(
                            "Build Terrain Grid",
                            $"{entry.file}  ({i + 1}/{placement.terrains.Length})",
                            (float)i / placement.terrains.Length);
                    }

                    if (BuildTile(entry, placement.resolution, size, rawFolder, root.transform))
                        built++;
                    else
                        return; // BuildTile has already logged why; a partial grid is not useful.
                }
            }
            finally
            {
                if (!Application.isBatchMode)
                    EditorUtility.ClearProgressBar();
            }

            // Recomputes which terrains neighbour which. Without it the tiles are
            // placed correctly but keep whatever connectivity they were created
            // with, which is none.
            Terrain.SetConnectivityDirty();

            AssetDatabase.SaveAssets();
            EditorSceneManager.MarkSceneDirty(scene);

            Debug.Log(
                $"Terrain grid built: {built} terrain(s) at {placement.resolution}x{placement.resolution}, " +
                $"{placement.terrainWidth} x {placement.terrainLength} m each, height {placement.terrainHeight}, " +
                $"grouping ID {GroupingId}, auto-connect on.\n" +
                $"Removed {removed} existing terrain(s) and {purged} stale asset(s).\n" +
                $"TerrainData written to {DataFolder}. The scene is dirty — save it to keep the grid.");
        }

        private static Placement LoadPlacement()
        {
            if (!File.Exists(PlacementPath))
            {
                Debug.LogError($"Terrain grid: no placement file at {PlacementPath}. " +
                               "Generate it with: node cnk-terrain-grid.js");
                return null;
            }

            Placement placement = JsonUtility.FromJson<Placement>(File.ReadAllText(PlacementPath));

            // Everything below is a loud failure rather than a fallback. These are
            // the assumptions the import is built on, and silently coping with a
            // file that breaks one of them produces terrain that looks plausible
            // and is wrong by a fixed factor — the hardest kind of error to spot.
            if (placement == null || placement.terrains == null || placement.terrains.Length == 0)
            {
                Debug.LogError($"Terrain grid: {PlacementPath} parsed to no terrains.");
                return null;
            }

            if (System.Array.IndexOf(ValidResolutions, placement.resolution) < 0)
            {
                Debug.LogError($"Terrain grid: resolution {placement.resolution} is not a Unity heightmap " +
                               $"resolution (need one of {string.Join(", ", ValidResolutions)}).");
                return null;
            }

            if (placement.depthBits != 16)
            {
                Debug.LogError($"Terrain grid: placement says {placement.depthBits}-bit samples; " +
                               "this importer only reads 16-bit.");
                return null;
            }

            // "Windows" is Unity's name for little-endian in the Import Raw dialog,
            // and is what the exporter writes.
            if (placement.byteOrder != "windows-little-endian")
            {
                Debug.LogError($"Terrain grid: placement says byte order '{placement.byteOrder}'; " +
                               "this importer only reads windows-little-endian.");
                return null;
            }

            if (placement.terrainWidth <= 0f || placement.terrainLength <= 0f || placement.terrainHeight <= 0f)
            {
                Debug.LogError($"Terrain grid: non-positive terrain size in {PlacementPath}.");
                return null;
            }

            return placement;
        }

        /// <summary>
        /// Removes every terrain already in the scene, ours or not. Scoped to the
        /// active scene so a loaded-but-not-active scene is left alone, and routed
        /// through Undo so a mistaken run is recoverable.
        /// </summary>
        private static int RemoveExistingTerrains(Scene scene)
        {
            var doomed = new List<GameObject>();

            Terrain[] terrains = Object.FindObjectsByType<Terrain>(
                FindObjectsInactive.Include, FindObjectsSortMode.None);
            foreach (Terrain terrain in terrains)
            {
                if (terrain.gameObject.scene == scene)
                    doomed.Add(terrain.gameObject);
            }

            // The previous run's parent, which outlives its children being deleted
            // and would otherwise accumulate as empty objects.
            foreach (GameObject go in scene.GetRootGameObjects())
            {
                if (go.name == RootName && !doomed.Contains(go))
                    doomed.Add(go);
            }

            foreach (GameObject go in doomed)
            {
                Debug.Log($"Terrain grid: removing existing '{go.name}'.");
                Undo.DestroyObjectImmediate(go);
            }

            return doomed.Count;
        }

        /// <summary>
        /// Deletes previously generated TerrainData assets. Without this a re-run
        /// that produced fewer tiles would leave the extras orphaned in the project,
        /// still occupying their ~8 MB each.
        /// </summary>
        private static int PurgeGeneratedAssets()
        {
            if (!AssetDatabase.IsValidFolder(DataFolder))
                return 0;

            int purged = 0;
            foreach (string guid in AssetDatabase.FindAssets("t:TerrainData", new[] { DataFolder }))
            {
                string path = AssetDatabase.GUIDToAssetPath(guid);
                if (!Path.GetFileName(path).StartsWith(AssetPrefix))
                    continue; // Not ours; leave anything hand-made in this folder alone.

                AssetDatabase.DeleteAsset(path);
                purged++;
            }

            return purged;
        }

        private static void EnsureDataFolder()
        {
            if (AssetDatabase.IsValidFolder(DataFolder))
                return;

            // AssetDatabase.CreateFolder generates the .meta itself, which is the
            // only allowed way to make one (CLAUDE.md).
            string parent = Path.GetDirectoryName(DataFolder).Replace('\\', '/');
            string leaf = Path.GetFileName(DataFolder);
            if (!AssetDatabase.IsValidFolder(parent))
                AssetDatabase.CreateFolder(Path.GetDirectoryName(parent).Replace('\\', '/'), Path.GetFileName(parent));

            AssetDatabase.CreateFolder(parent, leaf);
        }

        private static bool BuildTile(TerrainPlacement entry, int resolution, Vector3 size,
                                      string rawFolder, Transform parent)
        {
            string rawPath = Path.Combine(rawFolder, entry.file);
            if (!File.Exists(rawPath))
            {
                Debug.LogError($"Terrain grid: missing heightmap {rawPath}.");
                return false;
            }

            byte[] bytes = File.ReadAllBytes(rawPath);
            long expected = (long)resolution * resolution * 2L;
            if (bytes.LongLength != expected)
            {
                Debug.LogError($"Terrain grid: {entry.file} is {bytes.LongLength} bytes, " +
                               $"expected {expected} for {resolution}x{resolution} 16-bit.");
                return false;
            }

            float[,] heights = ReadHeights(bytes, resolution);

            var data = new TerrainData();

            // Order matters: assigning heightmapResolution reallocates the heightmap
            // and resets size to Unity's default, so setting size first would be
            // silently undone here.
            data.heightmapResolution = resolution;
            data.size = size;
            data.SetHeights(0, 0, heights);

            string assetPath = $"{DataFolder}/{Path.GetFileNameWithoutExtension(entry.file)}.asset";
            AssetDatabase.CreateAsset(data, assetPath);

            if (!Verify(data, heights, resolution, size, entry.file))
                return false;

            GameObject go = Terrain.CreateTerrainGameObject(data);
            go.name = Path.GetFileNameWithoutExtension(entry.file);
            go.transform.SetParent(parent, false);
            go.transform.localPosition = new Vector3(entry.posX, entry.posY, entry.posZ);
            Undo.RegisterCreatedObjectUndo(go, "Build Terrain Grid");

            Terrain terrain = go.GetComponent<Terrain>();
            terrain.groupingID = GroupingId;
            terrain.allowAutoConnect = true;

            return true;
        }

        /// <summary>
        /// Unpacks little-endian uint16 samples into the 0..1 normalised heights
        /// Unity stores. heights is indexed [y, x] with y running along world Z,
        /// which matches the .raw's row-major layout directly.
        /// </summary>
        private static float[,] ReadHeights(byte[] bytes, int resolution)
        {
            var heights = new float[resolution, resolution];
            const float toNormalised = 1f / 65535f;

            for (int y = 0; y < resolution; y++)
            {
                int sourceRow = FlipVertically ? resolution - 1 - y : y;
                int b = sourceRow * resolution * 2;

                for (int x = 0; x < resolution; x++)
                {
                    heights[y, x] = ((bytes[b] | (bytes[b + 1] << 8)) * toNormalised);
                    b += 2;
                }
            }

            return heights;
        }

        /// <summary>
        /// Confirms the terrain actually holds what was just assigned to it, rather
        /// than trusting the setters. Cheap: the heightmap is probed at a handful of
        /// points instead of read back whole, which for 2049x2049 would be 16 MB per
        /// tile to prove something a corner-and-centre sample already catches.
        /// </summary>
        private static bool Verify(TerrainData data, float[,] heights, int resolution, Vector3 size, string label)
        {
            if (data.heightmapResolution != resolution)
            {
                Debug.LogError($"Terrain grid: {label} resolution is {data.heightmapResolution}, " +
                               $"expected {resolution}.");
                return false;
            }

            if ((data.size - size).sqrMagnitude > 1e-6f)
            {
                Debug.LogError($"Terrain grid: {label} size is {data.size:F5}, expected {size:F5}.");
                return false;
            }

            int last = resolution - 1;
            int mid = resolution / 2;
            var probes = new[]
            {
                new Vector2Int(0, 0), new Vector2Int(last, 0),
                new Vector2Int(0, last), new Vector2Int(last, last),
                new Vector2Int(mid, mid)
            };

            // Unity keeps heights as 16-bit internally, so a correct round-trip lands
            // within one quantisation step; two is slack, not tolerance for a bug.
            const float epsilon = 2f / 65535f;

            foreach (Vector2Int p in probes)
            {
                float actual = data.GetHeights(p.x, p.y, 1, 1)[0, 0];
                float want = heights[p.y, p.x];
                if (Mathf.Abs(actual - want) > epsilon)
                {
                    Debug.LogError($"Terrain grid: {label} height at ({p.x},{p.y}) read back as {actual:F6}, " +
                                   $"wrote {want:F6}.");
                    return false;
                }
            }

            return true;
        }
    }
}

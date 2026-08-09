using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

namespace Noth1z1.EditorTools
{
    /// <summary>
    /// Sets <see cref="Terrain.detailObjectDistance"/> across every Terrain in
    /// the open scenes at once, because Unity's terrain inspector does not
    /// multi-edit and the region is 25 tiles.
    ///
    /// Zero stops detail objects being drawn at all, which is the cheapest way
    /// to get flora out of the way while its materials are being worked on —
    /// it changes only what is rendered, not the terrain data, so nothing about
    /// the flora itself is lost and restoring is the other menu item.
    ///
    /// Note this governs terrain *detail* objects (grass and detail meshes)
    /// specifically. Terrain trees are a separate system on a separate distance
    /// (<c>Terrain.treeDistance</c>) and are not touched here.
    ///
    /// The value lives on the Terrain component, not in TerrainData — the scene
    /// carries one <c>m_DetailObjectDistance</c> per tile — so this edits the
    /// scene and leaves the 25 TerrainData assets alone. That matters given
    /// those assets are binary and not LFS-tracked: a change here costs a scene
    /// diff rather than rewriting them into git history.
    /// </summary>
    public static class TerrainFloraToggle
    {
        /// <summary>
        /// Unity's own default, and what all 25 tiles were built with. Restoring
        /// to a named constant rather than to whatever each tile had before is
        /// deliberate: this is a blunt toggle, and remembering per-tile values
        /// would mean storing state that could go stale against the scene.
        /// </summary>
        private const float DefaultDetailDistance = 80f;

        private const float HiddenDetailDistance = 0f;

        [MenuItem("Noth1z1/Terrain/Hide Flora (Detail Distance 0)")]
        private static void HideFlora() => SetDetailObjectDistance(HiddenDetailDistance);

        [MenuItem("Noth1z1/Terrain/Show Flora (Detail Distance 80)")]
        private static void ShowFlora() => SetDetailObjectDistance(DefaultDetailDistance);

        /// <summary>
        /// Applies <paramref name="distance"/> to every Terrain in every open
        /// scene, and reports what actually changed.
        /// </summary>
        private static void SetDetailObjectDistance(float distance)
        {
            /* Inactive terrains included on purpose. A tile that is switched off
             * while something else is being looked at would otherwise keep the
             * old distance and come back disagreeing with its 24 neighbours,
             * which reads as flora popping in on one tile rather than as a tile
             * this tool skipped.
             *
             * FindObjectsByType is O(scene) and would be forbidden in per-tick
             * code by CLAUDE.md. This is an editor menu item that runs on a
             * click, which is the case that rule explicitly is not about. */
            Terrain[] terrains = Object.FindObjectsByType<Terrain>(
                FindObjectsInactive.Include, FindObjectsSortMode.None);

            if (terrains.Length == 0)
            {
                Debug.LogWarning(
                    "[Terrain] No Terrain components found in the open scenes, so nothing was " +
                    "changed. Open Assets/Scenes/NetTest.unity, or run " +
                    "Noth1z1 > Build Terrain Grid first.");
                return;
            }

            /* One undo entry for all 25 rather than 25. Collapsing is what makes
             * this reversible in practice — a toggle that takes 25 Ctrl+Z to
             * undo is one nobody trusts enough to use. */
            Undo.IncrementCurrentGroup();
            Undo.SetCurrentGroupName($"Set Terrain Detail Distance to {distance}");
            int undoGroup = Undo.GetCurrentGroup();

            int changed = 0;
            int alreadySet = 0;
            int refused = 0;

            foreach (Terrain terrain in terrains)
            {
                if (Mathf.Approximately(terrain.detailObjectDistance, distance))
                {
                    alreadySet++;
                    continue;
                }

                Undo.RecordObject(terrain, "Set Terrain Detail Object Distance");
                terrain.detailObjectDistance = distance;

                /* Read back rather than assume. Unity clamps this property to
                 * 0..250 inside the setter, so an out-of-range value would be
                 * quietly replaced instead of rejected. Both values this tool
                 * uses are in range, which is exactly why the check is worth
                 * keeping — it is the constants drifting that would break it,
                 * and that would otherwise show up as flora that never hides. */
                if (!Mathf.Approximately(terrain.detailObjectDistance, distance))
                {
                    Debug.LogError(
                        $"[Terrain] '{terrain.name}' reported {terrain.detailObjectDistance} after " +
                        $"being set to {distance} — Unity clamped or rejected the write.",
                        terrain);
                    refused++;
                    continue;
                }

                EditorUtility.SetDirty(terrain);
                EditorSceneManager.MarkSceneDirty(terrain.gameObject.scene);
                changed++;
            }

            Undo.CollapseUndoOperations(undoGroup);

            string summary =
                $"[Terrain] Detail object distance {distance} — {changed} changed, " +
                $"{alreadySet} already set, of {terrains.Length} terrains.";

            if (refused > 0)
                Debug.LogError(summary + $" {refused} did not take; see the errors above.");
            else
                Debug.Log(summary);
        }
    }
}

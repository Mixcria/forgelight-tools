using UnityEngine;

namespace Noth1z1.Audio
{
    /// <summary>
    /// What is under the player's feet, for the footstep matrix.
    ///
    /// Three sources in strict order, and the order is the whole design:
    ///
    ///   1. A <see cref="SurfaceTag"/> on the collider or above it. Explicit,
    ///      authored, always right.
    ///   2. A <see cref="TerrainCollider"/> — sample the tile's own alphamap at
    ///      the footfall and take the heaviest layer. This is real data: the
    ///      layer names come from the zone's eco table via TerrainSplatBuilder.
    ///   3. Anything else — match the object's name against the prop rules.
    ///      A heuristic; see <see cref="SurfaceTable"/>.
    ///
    /// ---------------------------------------------------------------------
    /// THE ALPHAMAP SAMPLE IS 1x1, DELIBERATELY
    ///
    /// `TerrainData.GetAlphamaps` allocates the block it returns, and these
    /// terrains are 2048 x 2048 over up to 23 layers — reading a whole map is
    /// 385 MB. So this reads a single texel at the footfall, which is a small
    /// allocation twice a second per audible player, and is exact at the point
    /// that matters. Caching a region instead would have to invalidate on
    /// movement and would be wrong at every region edge.
    /// </summary>
    public static class SurfaceResolver
    {
        /// <summary>How far down to look for ground. A step lands within a few centimetres.</summary>
        const float ProbeDistance = 1.6f;

        /// <summary>Above this depth of water the shallow set gives way to the swimming one.</summary>
        public const float ShallowWaterDepth = 0.9f;

        /// <summary>
        /// Casts down from a position and resolves what was hit.
        ///
        /// `QueryTriggerInteraction.Ignore` matters here for the same reason it
        /// does in the weapon trace: the imported lakes are TRIGGER mesh
        /// colliders, as the note on water records, so including triggers would make
        /// every shoreline read as solid water and every lake bed unreachable.
        /// Water is detected separately, by the caller, from the swim volume.
        /// </summary>
        public static SurfaceKind Resolve(SurfaceTable table, Vector3 footPosition, LayerMask mask)
        {
            if (table == null) return SurfaceKind.Dirt;

            Vector3 origin = footPosition + Vector3.up * 0.5f;

            if (!Physics.Raycast(origin, Vector3.down, out RaycastHit hit, ProbeDistance,
                    mask, QueryTriggerInteraction.Ignore))
                return table.Fallback;

            return Resolve(table, hit);
        }

        public static SurfaceKind Resolve(SurfaceTable table, RaycastHit hit)
        {
            if (table == null || hit.collider == null) return SurfaceKind.Dirt;

            // 1. An explicit tag beats everything.
            var tag = hit.collider.GetComponentInParent<SurfaceTag>();
            if (tag != null) return tag.Kind;

            // 2. Terrain says what it is.
            if (hit.collider is TerrainCollider terrainCollider)
            {
                Terrain terrain = terrainCollider.GetComponent<Terrain>();
                if (terrain != null && TryResolveTerrain(table, terrain, hit.point, out SurfaceKind terrainKind))
                    return terrainKind;
            }

            // 3. Fall back to the name.
            //    The collider's own object first, then its parents — an imported
            //    prop's collider sits on the prefab root, but a compound one is a
            //    child whose name is `collision` and says nothing.
            Transform t = hit.collider.transform;
            for (int depth = 0; depth < 4 && t != null; depth++)
            {
                if (table.TryMatch(table.PropRules, t.name, out SurfaceKind propKind)) return propKind;
                t = t.parent;
            }

            return table.Fallback;
        }

        /// <summary>
        /// The dominant terrain layer at a world position, mapped through the
        /// terrain rules.
        ///
        /// Returns false when the position is outside the tile, which happens
        /// at the seam between two terrains and would otherwise sample the
        /// clamped edge of the wrong one.
        /// </summary>
        static bool TryResolveTerrain(SurfaceTable table, Terrain terrain, Vector3 world, out SurfaceKind kind)
        {
            kind = table.Fallback;

            TerrainData data = terrain.terrainData;
            if (data == null || data.alphamapLayers == 0) return false;

            Vector3 local = world - terrain.transform.position;
            float u = local.x / data.size.x;
            float v = local.z / data.size.z;

            if (u < 0f || u > 1f || v < 0f || v > 1f) return false;

            int x = Mathf.Clamp(Mathf.RoundToInt(u * (data.alphamapWidth - 1)), 0, data.alphamapWidth - 1);
            int y = Mathf.Clamp(Mathf.RoundToInt(v * (data.alphamapHeight - 1)), 0, data.alphamapHeight - 1);

            float[,,] weights = data.GetAlphamaps(x, y, 1, 1);

            int best = 0;
            float bestWeight = -1f;
            for (int layer = 0; layer < data.alphamapLayers; layer++)
            {
                float w = weights[0, 0, layer];
                if (w > bestWeight)
                {
                    bestWeight = w;
                    best = layer;
                }
            }

            TerrainLayer[] layers = data.terrainLayers;
            if (layers == null || best >= layers.Length || layers[best] == null) return false;

            return table.TryMatch(table.TerrainRules, layers[best].name, out kind);
        }
    }
}

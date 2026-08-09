using System;
using UnityEngine;

namespace Noth1z1.Audio
{
    /// <summary>
    /// The ground types H1Z1 recorded footsteps for.
    ///
    /// This list is not a design choice — it is what the corpus contains. All
    /// 4 gaits (walk, run, jump, land) exist for all 10 of these and for
    /// nothing else, checked over the 1,213 files in `Player.bnk`. There are no
    /// snow, gravel, sand or carpet footsteps, so a surface table must fold
    /// those into one of these rather than invent an eleventh.
    ///
    /// `WaterShallow` is the exception and is a separate authored set
    /// (`Player_FS_*_Water_Shallow`), distinct from `Water` — wading against
    /// standing in it.
    /// </summary>
    public enum SurfaceKind
    {
        Dirt = 0,
        Grass = 1,
        Concrete = 2,
        Wood = 3,
        Metal = 4,
        MetalGrate = 5,
        MetalHollow = 6,
        Water = 7,
        WaterShallow = 8,
        ChainLink = 9,
        BarbedWire = 10,
    }

    public static class SurfaceKindNames
    {
        static readonly string[] Tokens =
        {
            "dirt", "grass", "concrete", "wood", "metal", "metal_grate",
            "metal_hollow", "water", "water_shallow", "chain_link", "barbed_wire",
        };

        /// <summary>The token used in a sound id: `footstep.run.metal_grate`.</summary>
        public static string ToId(SurfaceKind kind)
        {
            int index = (int)kind;
            return index >= 0 && index < Tokens.Length ? Tokens[index] : Tokens[0];
        }

        public static int Count => Tokens.Length;
    }

    /// <summary>
    /// The 44 footstep ids, built once.
    ///
    /// Composing `$"footstep.{gait}.{surface}"` at the call site is the obvious
    /// way and it allocates a string per footfall — around thirty a second with
    /// sixteen players in earshot, all of it garbage, on the hot path of a
    /// component that runs on every player every frame. The whole cross product
    /// is 44 strings; building them at type load costs nothing and the lookup
    /// afterwards is an array index.
    /// </summary>
    public static class FootstepIds
    {
        public enum Action { Walk = 0, Run = 1, Jump = 2, Land = 3 }

        static readonly string[] Actions = { "walk", "run", "jump", "land" };
        static readonly string[,] Ids = Build();

        static string[,] Build()
        {
            var table = new string[Actions.Length, SurfaceKindNames.Count];

            for (int a = 0; a < Actions.Length; a++)
                for (int s = 0; s < SurfaceKindNames.Count; s++)
                    table[a, s] = $"footstep.{Actions[a]}.{SurfaceKindNames.ToId((SurfaceKind)s)}";

            return table;
        }

        public static string Get(Action action, SurfaceKind surface)
        {
            int a = (int)action;
            int s = (int)surface;
            if (a < 0 || a >= Actions.Length) a = 0;
            if (s < 0 || s >= SurfaceKindNames.Count) s = 0;
            return Ids[a, s];
        }
    }

    /// <summary>
    /// Declares what a collider sounds like, overriding every heuristic.
    ///
    /// Put this on anything the name patterns get wrong. It is checked first
    /// precisely so that a wrong guess is a one-component fix rather than a
    /// reason to widen a pattern and break twenty other props.
    /// </summary>
    [DisallowMultipleComponent]
    public sealed class SurfaceTag : MonoBehaviour
    {
        public SurfaceKind Kind = SurfaceKind.Dirt;
    }

    /// <summary>
    /// Name patterns that decide what an imported prop or terrain layer sounds
    /// like.
    ///
    /// ---------------------------------------------------------------------
    /// THIS IS A HEURISTIC AND IT IS LABELLED AS ONE
    ///
    /// The imported world carries no surface data. ForgeLight's `.adr` declares
    /// textures and collision, not a material type, and nothing in the
    /// conversion invents one — so there is no measured answer to recover here
    /// the way there is for coordinates or vertex layouts.
    ///
    /// What there IS is a naming convention that the corpus follows closely:
    /// 789 model types with names like `Residential_Structures_Building01`,
    /// `City_Props_Road_Straight01` and `Common_Props_Fence_Chain01`. Matching
    /// on those is a guess, but it is a guess with a stated basis, it is data
    /// rather than code, and <see cref="SurfaceTag"/> overrides it wherever it
    /// is wrong.
    ///
    /// Terrain is better than a guess: the tile's own eco layers are named
    /// (`z2_asphalt`, `z2_grass_field`, `z2_river`) and those names come from
    /// the source data.
    ///
    /// ORDER MATTERS. The first matching row wins, so put the specific patterns
    /// above the general ones — `metal_grate` before `metal`, or every grate in
    /// the map reads as sheet metal.
    /// </summary>
    [CreateAssetMenu(menuName = "Noth1z1/Audio/Surface Table", fileName = "SurfaceTable")]
    public sealed class SurfaceTable : ScriptableObject
    {
        [Serializable]
        public struct Rule
        {
            [Tooltip("Matched case-insensitively as a substring of the object or layer name.")]
            public string Pattern;

            public SurfaceKind Kind;
        }

        [Tooltip("Checked against the terrain layer name at the footfall. From the zone's own eco table.")]
        public Rule[] TerrainRules = new Rule[0];

        [Tooltip("Checked against the collider's object name, then its parents'. First match wins.")]
        public Rule[] PropRules = new Rule[0];

        [Tooltip("Used when nothing matches. Dirt, because most of the map is ground.")]
        public SurfaceKind Fallback = SurfaceKind.Dirt;

        public bool TryMatch(Rule[] rules, string name, out SurfaceKind kind)
        {
            kind = Fallback;
            if (rules == null || string.IsNullOrEmpty(name)) return false;

            for (int i = 0; i < rules.Length; i++)
            {
                string pattern = rules[i].Pattern;
                if (string.IsNullOrEmpty(pattern)) continue;

                if (name.IndexOf(pattern, StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    kind = rules[i].Kind;
                    return true;
                }
            }

            return false;
        }
    }
}

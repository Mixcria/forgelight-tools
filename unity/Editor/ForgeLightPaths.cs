using System;
using System.IO;
using UnityEditor;
using UnityEngine;

namespace Noth1z1.EditorTools
{
    /// <summary>
    /// Where the extraction output lives, on THIS machine.
    ///
    /// The C# counterpart to <c>paths.js</c> on the tools side, and it resolves
    /// the same way so the two halves cannot disagree about where a file went:
    ///
    ///   1. the <c>FORGELIGHT_DATA</c> environment variable, if set
    ///   2. otherwise an <see cref="EditorPrefs"/> value, set from the menu
    ///      item below, so it survives without touching system environment
    ///   3. otherwise <c>&lt;project&gt;/../forgelight-data</c>
    ///
    /// Every importer here goes through this rather than holding a literal, for
    /// a reason worth stating: a const path is invisible until it fails, and
    /// when it fails it fails as "file not found" — which reads as *the
    /// extraction did not run* rather than as *you are looking in the wrong
    /// place*. Those want different fixes.
    /// </summary>
    public static class ForgeLightPaths
    {
        private const string PrefKey = "ForgeLight.DataRoot";

        /// <summary>Root of the extraction output. Never null.</summary>
        public static string Data
        {
            get
            {
                var env = Environment.GetEnvironmentVariable("FORGELIGHT_DATA");
                if (!string.IsNullOrEmpty(env)) return env;

                var pref = EditorPrefs.GetString(PrefKey, string.Empty);
                if (!string.IsNullOrEmpty(pref)) return pref;

                // Application.dataPath is <project>/Assets.
                var project = Directory.GetParent(Application.dataPath)?.FullName ?? ".";
                return Path.Combine(Directory.GetParent(project)?.FullName ?? project, "forgelight-data");
            }
        }

        /// <summary>A path beneath <see cref="Data"/>.</summary>
        public static string Combine(params string[] parts)
        {
            var path = Data;
            foreach (var part in parts) path = Path.Combine(path, part);
            return path;
        }

        /// <summary>
        /// True if the root exists. Callers report their own missing-input
        /// message; this only distinguishes "wrong root" from "not extracted".
        /// </summary>
        public static bool DataRootExists => Directory.Exists(Data);

        /// <summary>
        /// A message worth printing before any "file not found" from an
        /// importer, because it names the likelier of the two causes.
        /// </summary>
        public static string Describe()
        {
            var source = !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("FORGELIGHT_DATA"))
                ? "FORGELIGHT_DATA"
                : !string.IsNullOrEmpty(EditorPrefs.GetString(PrefKey, string.Empty))
                    ? "ForgeLight > Set Data Folder"
                    : "default (../forgelight-data)";

            return $"ForgeLight data root: {Data}  [{source}]"
                   + (DataRootExists ? string.Empty : "  — THIS FOLDER DOES NOT EXIST");
        }

        [MenuItem("ForgeLight/Set Data Folder...")]
        private static void SetDataFolder()
        {
            var picked = EditorUtility.OpenFolderPanel(
                "Select the forgelight-tools output folder (FORGELIGHT_DATA)",
                DataRootExists ? Data : Application.dataPath,
                string.Empty);

            if (string.IsNullOrEmpty(picked)) return;

            EditorPrefs.SetString(PrefKey, picked);
            Debug.Log(Describe());
        }

        [MenuItem("ForgeLight/Where Is My Data?")]
        private static void ReportDataFolder() => Debug.Log(Describe());
    }
}

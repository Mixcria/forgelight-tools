using System.Collections.Generic;
using System.IO;
using Noth1z1.Audio;
using Noth1z1.Player;
using Noth1z1.UI;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.SceneManagement;

namespace Noth1z1.EditorTools.Audio
{
    /// <summary>
    /// Puts the audio system into the scenes and onto the player prefab.
    ///
    ///     Noth1z1 > Audio > Install Audio Into Scenes
    ///
    /// Runs AFTER each scene's own builder and is re-runnable — the same
    /// arrangement, and for the same reason, as <c>HudSceneInstaller</c>: the
    /// builders regenerate their scenes from scratch, so anything added from
    /// the outside is lost on a rebuild and put back by re-running this. That
    /// is a recoverable order rather than a silent one.
    ///
    /// ---------------------------------------------------------------------
    /// FOUND BY COMPONENT, NEVER BY NAME
    ///
    /// A renamed object is still the audio rig, and an unrelated object called
    /// "Audio" is not. Same rule the HUD installer uses, and the same failure it
    /// avoids: two directors, both answering <c>AudioDirector.Instance</c>, with
    /// half the sounds going to whichever won the race.
    ///
    /// ---------------------------------------------------------------------
    /// THE RIG SURVIVES A SCENE LOAD, AND THAT IS WHY IT IS ITS OWN OBJECT
    ///
    /// Music has to continue across the menu-to-game boundary — cutting it at
    /// the load is worse than having none. So the director marks itself
    /// <c>DontDestroyOnLoad</c>, which requires it to be a ROOT object: Unity
    /// refuses the call on a child, with a warning that is easy to miss and a
    /// result (the object dies at the next load) that reads as the audio system
    /// randomly failing after the first scene change.
    /// </summary>
    public static class AudioSceneInstaller
    {
        const string PlayerPrefabPath = "Assets/Prefabs/PlayerCapsule.prefab";
        const string RigName = "AudioRig";

        static readonly string[] Scenes =
        {
            "Assets/Scenes/MainMenu.unity",
            "Assets/Scenes/NetTest.unity",
            "Assets/Scenes/Training.unity",
        };

        [MenuItem("Noth1z1/Audio/Install Audio Into Scenes", priority = 110)]
        public static void Install()
        {
            var bank = AssetDatabase.LoadAssetAtPath<SoundBank>("Assets/Resources/Audio/SoundBank.asset");
            if (bank == null)
            {
                Debug.LogError("No SoundBank at Assets/Resources/Audio/SoundBank.asset — " +
                               "run Noth1z1 > Audio > Import Audio first.");
                return;
            }

            int playerChanges = InstallOnPlayerPrefab();
            var installed = new List<string>();

            foreach (string scenePath in Scenes)
            {
                if (!File.Exists(scenePath))
                {
                    Debug.LogWarning($"Scene missing, skipped: {scenePath}");
                    continue;
                }

                if (InstallInScene(scenePath))
                    installed.Add(Path.GetFileNameWithoutExtension(scenePath));
            }

            AssetDatabase.SaveAssets();

            Debug.Log($"[AudioSceneInstaller] rig installed into {installed.Count} scene(s): " +
                      $"{string.Join(", ", installed)}. Player prefab: {playerChanges} component(s) added.");
        }

        /// <summary>Batch entry point: import, then install.</summary>
        public static void InstallBatch()
        {
            AudioImport.RunBatch();
            Install();
        }

        // ------------------------------------------------------------------

        /// <summary>
        /// Adds the per-player audio components to the prefab.
        ///
        /// All three read public state and write nothing, so they are safe on
        /// every peer including the server — where <c>AudioDirector.Enabled</c>
        /// is false and they cost a few property reads a frame.
        ///
        /// <see cref="WeaponAudio"/> is only added when <c>PlayerWeapon</c> is
        /// present, because it requires it: adding it to a prefab without one
        /// makes Unity add a <c>PlayerWeapon</c> too, which would arm every
        /// player as a side effect of installing audio.
        /// </summary>
        static int InstallOnPlayerPrefab()
        {
            var prefab = AssetDatabase.LoadAssetAtPath<GameObject>(PlayerPrefabPath);
            if (prefab == null)
            {
                Debug.LogWarning($"Player prefab not found at {PlayerPrefabPath} — " +
                                 "players will be silent until it exists.");
                return 0;
            }

            GameObject root = PrefabUtility.LoadPrefabContents(PlayerPrefabPath);
            int added = 0;

            try
            {
                if (root.GetComponent<PlayerController>() == null)
                {
                    Debug.LogWarning($"{PlayerPrefabPath} has no PlayerController — skipped.");
                    return 0;
                }

                if (root.GetComponent<PlayerFootstepAudio>() == null)
                {
                    root.AddComponent<PlayerFootstepAudio>();
                    added++;
                }

                if (root.GetComponent<PlayerBodyAudio>() == null)
                {
                    root.AddComponent<PlayerBodyAudio>();
                    added++;
                }

                if (root.GetComponent<Noth1z1.Weapons.PlayerWeapon>() != null &&
                    root.GetComponent<WeaponAudio>() == null)
                {
                    root.AddComponent<WeaponAudio>();
                    added++;
                }

                if (added > 0) PrefabUtility.SaveAsPrefabAsset(root, PlayerPrefabPath);
            }
            finally
            {
                PrefabUtility.UnloadPrefabContents(root);
            }

            return added;
        }

        static bool InstallInScene(string scenePath)
        {
            Scene scene = EditorSceneManager.OpenScene(scenePath, OpenSceneMode.Single);
            bool dirty = false;

            AudioDirector director = FindInScene<AudioDirector>(scene);

            if (director == null)
            {
                var rig = new GameObject(RigName);
                SceneManager.MoveGameObjectToScene(rig, scene);

                director = rig.AddComponent<AudioDirector>();
                rig.AddComponent<MusicDirector>();
                rig.AddComponent<AudioRigBootstrap>();

                dirty = true;
            }
            else if (director.transform.parent != null)
            {
                /* A director parented under something cannot call
                 * DontDestroyOnLoad, so it dies at the first scene change and
                 * the music stops. Reported rather than silently re-parented:
                 * moving somebody's object out from under them is worse than
                 * telling them it is in the wrong place. */
                Debug.LogError($"{scenePath}: the AudioDirector on '{director.name}' is not a root object. " +
                               "Move it to the scene root, or music will stop at the next scene load.");
            }

            // The menu gets its own listener component; the game gets one on the
            // player's camera, which PlayerCameraRig spawns at runtime.
            if (scenePath.EndsWith("MainMenu.unity") && EnsureMenuAudio(scene)) dirty = true;

            if (EnsureListener(scene)) dirty = true;

            if (dirty)
            {
                EditorSceneManager.MarkSceneDirty(scene);
                EditorSceneManager.SaveScene(scene, scenePath);
            }

            return dirty;
        }

        /// <summary>
        /// Puts <see cref="MenuAudio"/> beside the menu controller.
        ///
        /// On the controller's own object rather than on the rig, so its
        /// <c>GetComponentInParent</c> resolves without a serialized reference
        /// and a rebuilt menu scene does not leave it pointing at nothing.
        /// </summary>
        static bool EnsureMenuAudio(Scene scene)
        {
            MainMenuController controller = FindInScene<MainMenuController>(scene);
            if (controller == null)
            {
                Debug.LogWarning("MainMenu has no MainMenuController — menu sounds not installed.");
                return false;
            }

            if (controller.GetComponent<MenuAudio>() != null) return false;

            controller.gameObject.AddComponent<MenuAudio>();
            return true;
        }

        /// <summary>
        /// Makes sure something can hear.
        ///
        /// <c>AudioDirector</c> disables itself entirely when there is no
        /// listener — that is what keeps a dedicated server free of audio work —
        /// so a scene with none is silent with no error at all. In the menu the
        /// listener belongs on the menu camera. In NetTest it does NOT: that
        /// scene's Main Camera is disabled the moment play starts and the
        /// player's own camera takes over, so a listener there would go with it.
        /// <see cref="AudioRigBootstrap"/> handles that case at runtime.
        /// </summary>
        static bool EnsureListener(Scene scene)
        {
            if (FindInScene<AudioListener>(scene) != null) return false;

            Camera camera = FindInScene<Camera>(scene);
            if (camera == null) return false;

            camera.gameObject.AddComponent<AudioListener>();
            return true;
        }

        static T FindInScene<T>(Scene scene) where T : Component
        {
            foreach (GameObject root in scene.GetRootGameObjects())
            {
                var found = root.GetComponentInChildren<T>(includeInactive: true);
                if (found != null) return found;
            }

            return null;
        }
    }
}

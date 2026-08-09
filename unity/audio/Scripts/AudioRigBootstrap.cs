using UnityEngine;

namespace Noth1z1.Audio
{
    /// <summary>
    /// Keeps the audio rig alive across scene loads, and keeps the listener on
    /// whichever camera is actually rendering.
    ///
    /// ---------------------------------------------------------------------
    /// THE LISTENER PROBLEM IS THE CULL-DISTANCE BUG, IN AUDIO
    ///
    /// CLAUDE.md records that `ZonePropTuning`'s entire output went to a camera
    /// that stops rendering the moment you press Play: `PlayerCameraRig`
    /// disables the scene's Main Camera at runtime and hands over to the
    /// player's own, spawned from a prefab. Nothing reported a failure because
    /// nothing failed.
    ///
    /// An AudioListener has exactly that shape and a worse symptom. Put it on
    /// the scene camera and every 3D sound is mixed from a point that is no
    /// longer where the player is — usually the world origin — so footsteps and
    /// gunfire arrive at a plausible volume from entirely the wrong direction.
    /// It sounds like broken spatialisation rather than a dead camera.
    ///
    /// So the listener is not placed at build time. This finds the camera that
    /// is enabled and rendering, and moves the listener onto it, re-checking
    /// periodically because the player's camera does not exist until Fish-Net
    /// spawns them — seconds after the scene loads.
    ///
    /// ---------------------------------------------------------------------
    /// EXACTLY ONE LISTENER
    ///
    /// Unity warns about a second one and then mixes from an unspecified one of
    /// them. Extra listeners are disabled rather than destroyed, because a
    /// listener on a prefab-spawned camera belongs to that prefab and deleting
    /// it would be undone by the next spawn anyway.
    ///
    /// The poll is slow on purpose. This is the same shape as `HudController`'s
    /// hunt for the local player, and the same reasoning: the answer changes a
    /// handful of times per session, so a per-frame scan is a scene walk for
    /// nothing.
    /// </summary>
    [DisallowMultipleComponent]
    public sealed class AudioRigBootstrap : MonoBehaviour
    {
        [Tooltip("Seconds between checks for the camera that is actually rendering.")]
        [SerializeField] float _pollInterval = 0.5f;

        [Tooltip("Keep the rig across scene loads, so music survives the menu-to-game boundary.")]
        [SerializeField] bool _persist = true;

        float _nextPoll;
        Camera _listenerCamera;

        void Awake()
        {
            if (!_persist) return;

            /* DontDestroyOnLoad is refused on a child object, and the refusal is
             * a warning rather than an error — so a rig parented under something
             * simply dies at the next load, and the music stops. Fail loudly
             * instead; the installer also checks this at build time. */
            if (transform.parent != null)
            {
                Debug.LogError($"[AudioRigBootstrap] '{name}' is not a root object, so it cannot persist " +
                               "across scene loads. Move it to the scene root.", this);
                return;
            }

            DontDestroyOnLoad(gameObject);
        }

        void Update()
        {
            if (Time.unscaledTime < _nextPoll) return;
            _nextPoll = Time.unscaledTime + _pollInterval;

            /* Deliberately NOT gated on `AudioDirector.Enabled`. The director
             * builds its pool only once a listener exists, and this is the
             * thing that puts one there — gating on it deadlocks the two, and
             * the symptom is a game that is silent with nothing in the log.
             *
             * On a headless server there is no camera, so this finds nothing,
             * adds nothing, and the director stays disabled. */
            EnsureListenerOnActiveCamera();
        }

        void EnsureListenerOnActiveCamera()
        {
            Camera target = ResolveActiveCamera();
            if (target == null || target == _listenerCamera) return;

            var listener = target.GetComponent<AudioListener>();
            if (listener == null) listener = target.gameObject.AddComponent<AudioListener>();
            listener.enabled = true;

            // Silence every other listener rather than destroying it: one on a
            // prefab-spawned camera belongs to the prefab and would come back.
            foreach (AudioListener other in FindObjectsByType<AudioListener>(FindObjectsSortMode.None))
                if (other != listener) other.enabled = false;

            _listenerCamera = target;
        }

        /// <summary>
        /// The camera that is drawing, which is not necessarily
        /// <c>Camera.main</c>.
        ///
        /// `Camera.main` returns the first ENABLED camera tagged MainCamera, so
        /// it is usually right — but a player camera spawned from a prefab may
        /// not carry the tag, and a scene camera that has been disabled is
        /// correctly excluded. Falling back to the highest-depth enabled camera
        /// covers both.
        /// </summary>
        static Camera ResolveActiveCamera()
        {
            Camera main = Camera.main;
            if (main != null && main.isActiveAndEnabled) return main;

            Camera best = null;
            foreach (Camera camera in Camera.allCameras)
            {
                if (!camera.isActiveAndEnabled) continue;
                if (best == null || camera.depth > best.depth) best = camera;
            }

            return best;
        }
    }
}

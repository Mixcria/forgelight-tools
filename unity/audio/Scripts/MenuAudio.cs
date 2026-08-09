using System.Collections.Generic;
using Noth1z1.UI;
using UnityEngine;

namespace Noth1z1.Audio
{
    /// <summary>
    /// The front-end's sound: the lobby theme, and a click on every row.
    ///
    /// ---------------------------------------------------------------------
    /// IT SUBSCRIBES; IT DOES NOT PATCH
    ///
    /// `MainMenuPage` already raises `ItemClicked` and `ItemHoverChanged`, and
    /// `MainMenuFlow` already raises `StageChanged`. Those exist for the
    /// controller and the tooltip bar, and they are exactly the edges audio
    /// needs — so this component listens and NOTHING in the front-end changes.
    ///
    /// That is worth stating because the obvious alternative is to sprinkle
    /// `AudioDirector.Play` through `MainMenuController`, which would put audio
    /// in the middle of navigation logic and make the menu untestable without
    /// a sound system. Deleting this component removes the sound and leaves the
    /// menu exactly as it was.
    ///
    /// ---------------------------------------------------------------------
    /// PER-ROW SOUNDS ARE THE SOURCE'S OWN
    ///
    /// H1Z1 authored a separate cue for each CHARACTER category —
    /// `UI_KotK_Menu_Gear`, `_Weapons`, `_Rides`, `_Emote` — matching the four
    /// rows that `MainMenuController` routes to the one APPEARANCE screen. So
    /// the row id maps to a sound id here, and anything not in the table falls
    /// back to the generic select. A row added to the menu is therefore audible
    /// immediately and can be given its own sound later.
    /// </summary>
    [DisallowMultipleComponent]
    public sealed class MenuAudio : MonoBehaviour
    {
        [Header("Menu")]
        [SerializeField] MainMenuController _controller;
        [SerializeField] MainMenuFlow _flow;

        [Header("Music")]
        [Tooltip("Cue for the menu itself. The 2017 King of the Kill main theme.")]
        [SerializeField] string _menuMusic = "music.main_menu";

        [Tooltip("Cue while the loading screen is up.")]
        [SerializeField] string _loadingMusic = "music.loading";

        [Header("Rows")]
        [Tooltip("Row id -> sound id. Anything unlisted plays ui.select.")]
        [SerializeField] List<RowSound> _rowSounds = new List<RowSound>
        {
            new RowSound { ItemId = "gear",        SoundId = "ui.menu_gear" },
            new RowSound { ItemId = "weapons",     SoundId = "ui.menu_weapons" },
            new RowSound { ItemId = "rides",       SoundId = "ui.menu_rides" },
            new RowSound { ItemId = "emotes",      SoundId = "ui.menu_emote" },
            new RowSound { ItemId = "back",        SoundId = "ui.back" },
            new RowSound { ItemId = "play",        SoundId = "ui.start_button" },
        };

        [System.Serializable]
        public struct RowSound
        {
            public string ItemId;
            public string SoundId;
        }

        readonly List<MainMenuPage> _subscribed = new List<MainMenuPage>();

        void Awake()
        {
            if (_controller == null) _controller = GetComponentInParent<MainMenuController>();
            if (_controller == null) _controller = FindAnyObjectByType<MainMenuController>();
            if (_flow == null) _flow = FindAnyObjectByType<MainMenuFlow>();
        }

        void OnEnable()
        {
            Subscribe();

            if (_flow != null) _flow.StageChanged += OnStageChanged;
            if (_controller != null) _controller.ActionInvoked += OnActionInvoked;

            /* Start the theme here rather than in Awake. The music director may
             * not exist yet at Awake time on a scene load, and OnEnable runs
             * after every Awake in the scene. */
            MusicDirector music = MusicDirector.Instance;
            if (music != null && !string.IsNullOrEmpty(_menuMusic)) music.Play(_menuMusic);
        }

        void OnDisable()
        {
            Unsubscribe();
            if (_flow != null) _flow.StageChanged -= OnStageChanged;
            if (_controller != null) _controller.ActionInvoked -= OnActionInvoked;
        }

        /// <summary>
        /// The launch cue, on the same event `MatchLauncher` listens to.
        ///
        /// Two subscribers to one event rather than a call from inside the
        /// launcher: the launcher's job is deciding which scene to load, and it
        /// should not also have to know that starting a match makes a noise.
        ///
        /// The mode ids are the launcher's own — `solo`, `duos`, `fives`,
        /// `training` — and they are matched here rather than assumed, so a row
        /// that does something else keeps the ordinary click it already got from
        /// <see cref="OnItemClicked"/>.
        /// </summary>
        void OnActionInvoked(string itemId)
        {
            switch (itemId)
            {
                case "solo":
                case "duos":
                case "fives":
                case "training":
                    AudioDirector director = AudioDirector.Instance;
                    MusicDirector music = MusicDirector.Instance;

                    if (director != null) director.Play2D("ui.launch_game");

                    /* The theme is stopped rather than crossfaded into the
                     * launch cue: they are the same piece of music in two
                     * arrangements, so overlapping them is the one combination
                     * that sounds wrong rather than merely busy. */
                    if (music != null) music.Play("music.launch_game");
                    break;
            }
        }

        // ------------------------------------------------------------------

        /// <summary>
        /// Hooks every page the controller knows about.
        ///
        /// Pages are found through the controller rather than by scanning the
        /// scene, so a page that is deliberately not registered — a debug screen,
        /// a half-built one — stays silent instead of becoming audible by
        /// accident.
        /// </summary>
        void Subscribe()
        {
            Unsubscribe();
            if (_controller == null) return;

            foreach (MainMenuPage page in _controller.GetComponentsInChildren<MainMenuPage>(includeInactive: true))
            {
                if (page == null) continue;

                page.ItemClicked += OnItemClicked;
                page.ItemHoverChanged += OnItemHoverChanged;
                _subscribed.Add(page);
            }
        }

        void Unsubscribe()
        {
            foreach (MainMenuPage page in _subscribed)
            {
                if (page == null) continue;
                page.ItemClicked -= OnItemClicked;
                page.ItemHoverChanged -= OnItemHoverChanged;
            }

            _subscribed.Clear();
        }

        // ------------------------------------------------------------------

        void OnItemClicked(MainMenuPage page, MainMenuNavItem item)
        {
            AudioDirector director = AudioDirector.Instance;
            if (director == null || item == null) return;

            director.Play2D(SoundFor(item.Id));
        }

        void OnItemHoverChanged(MainMenuPage page, MainMenuNavItem item, bool hovered)
        {
            if (!hovered) return;

            AudioDirector director = AudioDirector.Instance;
            if (director == null) return;

            /* `ui.hover` carries a cooldown in the map. Dragging the pointer
             * across a list of rows raises one of these per row per frame at the
             * boundaries, and without the cooldown that is a burst rather than a
             * tick. The cooldown lives on the sound rather than here so every
             * caller gets it. */
            director.Play2D("ui.hover");
        }

        void OnStageChanged(MainMenuFlow.Stage stage)
        {
            AudioDirector director = AudioDirector.Instance;
            MusicDirector music = MusicDirector.Instance;
            if (director == null) return;

            /* `UI_KotK_LoadingScreen`, `UI_Show_Loading_Screen` and
             * `UI_Hide_Loading_Screen` all exist as events and all three play
             * NOTHING — they are SetState actions that move the music system
             * between states. So the loading stage is scored by its music cue
             * and has no interface sound, which is what the game did. */
            switch (stage)
            {
                case MainMenuFlow.Stage.Title:
                    director.Play2D("ui.start_screen");
                    break;

                case MainMenuFlow.Stage.Loading:
                    if (music != null && !string.IsNullOrEmpty(_loadingMusic)) music.Play(_loadingMusic);
                    break;

                case MainMenuFlow.Stage.Menu:
                    director.Play2D("ui.menu_transition");
                    if (music != null && !string.IsNullOrEmpty(_menuMusic)) music.Play(_menuMusic);
                    break;

                default:
                    director.Play2D("ui.transition_in");
                    break;
            }
        }

        string SoundFor(string itemId)
        {
            for (int i = 0; i < _rowSounds.Count; i++)
                if (_rowSounds[i].ItemId == itemId) return _rowSounds[i].SoundId;

            return "ui.select";
        }
    }
}

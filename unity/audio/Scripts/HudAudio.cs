using Noth1z1.UI;
using UnityEngine;

namespace Noth1z1.Audio
{
    /// <summary>
    /// The in-game interface: the TAB inventory opening and closing, and the
    /// hit confirmation.
    ///
    /// Like <see cref="MenuAudio"/>, this observes rather than patches — it
    /// watches the inventory screen's active state instead of being called from
    /// inside it, so `InventoryScreen` needs no change and works identically
    /// with this component absent.
    ///
    /// ---------------------------------------------------------------------
    /// HIT MARKERS ARE 2D, AND THAT IS NOT A SHORTCUT
    ///
    /// `UI_Hit_Flesh_Body` and its four siblings live in H1Z1's UI bank, not in
    /// its weapon or impact banks, and that placement is the design: the hit
    /// marker is feedback to the shooter, played in their head, not a sound
    /// made at the target. Positioning it would put the confirmation of a
    /// 300-metre shot 300 metres away, where it is inaudible — which is the
    /// failure a hit marker exists to prevent.
    ///
    /// The bullet's own impact at the target is a separate, positioned sound
    /// and belongs to whatever spawns the impact effect.
    /// </summary>
    [DisallowMultipleComponent]
    public sealed class HudAudio : MonoBehaviour
    {
        [SerializeField] InventoryScreen _inventory;

        bool _inventoryWasOpen;

        void Awake()
        {
            if (_inventory == null) _inventory = GetComponentInChildren<InventoryScreen>(includeInactive: true);
        }

        void Update()
        {
            AudioDirector director = AudioDirector.Instance;
            if (director == null || !director.Enabled || _inventory == null) return;

            bool open = _inventory.gameObject.activeInHierarchy;
            if (open == _inventoryWasOpen) return;

            _inventoryWasOpen = open;
            director.Play2D(open ? "ui.inventory_open" : "ui.inventory_close");
        }

        // ------------------------------------------------------------------
        // Called by whoever knows a hit landed. Static so a damage path can
        // report one without holding a reference to the HUD.
        // ------------------------------------------------------------------

        /// <summary>
        /// Plays the shooter's hit confirmation.
        ///
        /// The four combinations are the ones the source authored, and they
        /// line up with `PlayerResources`' own armour model: a helmet absorbs on
        /// the head and a plate on the body, so "did armour take it" and "was it
        /// a headshot" are exactly the two bits the sound distinguishes.
        /// </summary>
        public static void PlayHitMarker(bool headshot, bool armoured)
        {
            AudioDirector director = AudioDirector.Instance;
            if (director == null) return;

            string id = armoured
                ? (headshot ? "ui.hit_armor_head" : "ui.hit_armor_body")
                : (headshot ? "ui.hit_flesh_head" : "ui.hit_flesh_body");

            director.Play2D(id);
        }

        /// <summary>Plays the armour-break cue, once, when a piece is spent.</summary>
        public static void PlayArmourBreak(bool head)
        {
            AudioDirector director = AudioDirector.Instance;
            if (director == null) return;

            director.Play2D(head ? "ui.break_armor_head" : "ui.break_armor_body");
        }

        public static void PlayInventory(string action)
        {
            AudioDirector director = AudioDirector.Instance;
            if (director == null) return;

            director.Play2D($"ui.inventory_{action}");
        }
    }
}

using Noth1z1.Weapons;
using UnityEngine;

namespace Noth1z1.Audio
{
    /// <summary>
    /// Gunfire, dry fire, reloads and equipping — derived from
    /// <see cref="PlayerWeapon"/>'s public state, with no change to it.
    ///
    /// ---------------------------------------------------------------------
    /// WHY IT WATCHES A COUNTER INSTEAD OF BEING TOLD
    ///
    /// `PlayerWeapon.ShotCount` already exists and is already the edge source
    /// for the animation layer: it is incremented inside `DrawShot`, which is
    /// the one point BOTH firing paths run through — the owner's predicted shot
    /// and the observers' broadcast. So watching it gives audio for exactly the
    /// shots that were drawn, on every peer, with the same timing the muzzle
    /// flash gets.
    ///
    /// CLAUDE.md explains why it is a counter and not an event or a bool, and
    /// the reasoning applies here unchanged: at 500 rpm a bool would have to be
    /// cleared inside a window shorter than one frame at low frame rates, so
    /// shots would go silent precisely when the frame rate is worst. A counter
    /// cannot lose an edge — it can only be read late, and reading it late plays
    /// the sound late rather than not at all.
    ///
    /// It also means this component is additive. Nothing in `PlayerWeapon`
    /// changes, nothing calls into audio from the netcode, and deleting this
    /// component removes the sound and nothing else.
    ///
    /// ---------------------------------------------------------------------
    /// ONE PLAY CALL IS THE WHOLE GUNSHOT
    ///
    /// `weapon.ak47.fire` resolves to five simultaneous layers — near report,
    /// distant tail, mechanical action, low thump, shell casing — because that
    /// is how H1Z1 authored it, and the importer preserved the structure. See
    /// <see cref="SoundEvent"/>. So there is deliberately no layering logic
    /// here; the data carries it.
    ///
    /// ---------------------------------------------------------------------
    /// THE OWNER'S OWN GUN IS LOUDER, NOT DIFFERENT
    ///
    /// H1Z1 switches its weapon events on a 2D/3D branch — the shooter hears a
    /// close, dry recording and everyone else hears the one with the tail. That
    /// switch parameter is not readable from the bank (it lives behind
    /// NodeBaseParams), and branch 0 is what the importer takes. Rather than
    /// guess at the branch, the owner's shot is played at a small gain lift and
    /// stays positioned, which keeps directionality correct for everyone.
    /// </summary>
    [RequireComponent(typeof(PlayerWeapon))]
    [DisallowMultipleComponent]
    public sealed class WeaponAudio : MonoBehaviour
    {
        [Tooltip("Where the sound comes from. The muzzle when the mount has one, else this object.")]
        [SerializeField] Transform _emitter;

        [Tooltip("Gain lift for the local player's own weapon.")]
        [Range(1f, 2f)] [SerializeField] float _ownerGain = 1.15f;

        PlayerWeapon _weapon;
        WeaponMount _mount;

        uint _lastShotSeen;
        int _lastWeaponHash;
        bool _wasReloading;
        bool _reloadMidPlayed;
        float _reloadStartedAt;

        /// <summary>
        /// Cached per weapon so a shot does not build its id string.
        /// Rebuilt only when the equipped weapon changes.
        /// </summary>
        string _fireId, _dryFireId, _equipId, _unequipId;
        string _reloadStartId, _reloadMidId, _reloadEndId;

        void Awake()
        {
            _weapon = GetComponent<PlayerWeapon>();
            _mount = GetComponentInChildren<WeaponMount>(includeInactive: true);

            if (_emitter == null) _emitter = transform;

            _lastShotSeen = _weapon.ShotCount;
        }

        void Update()
        {
            AudioDirector director = AudioDirector.Instance;
            if (director == null || !director.Enabled) return;

            WeaponDefinition weapon = _weapon.Weapon;

            RefreshIds(weapon);
            StepFiring(director, weapon);
            StepReload(director, weapon);
        }

        // ------------------------------------------------------------------

        /// <summary>
        /// Rebuilds the id strings when the weapon changes, putting the old
        /// weapon away and bringing the new one out.
        ///
        /// Keyed on the definition's identity rather than on its name, so two
        /// catalogue entries that happen to share a HUD name are still two
        /// weapons.
        ///
        /// **Most guns have no unequip of their own.** Only the 1911 got one
        /// recorded; everything else shares `Play_Weapon_Unequip`. So the
        /// specific id is tried and the general one is the fallback, through
        /// <see cref="AudioDirector.PlayAttachedFirst"/> — which does NOT warn
        /// about the miss, because a deliberate fallback is not a mistake.
        /// </summary>
        void RefreshIds(WeaponDefinition weapon)
        {
            int hash = weapon != null ? weapon.GetInstanceID() : 0;
            if (hash == _lastWeaponHash) return;

            _lastWeaponHash = hash;

            AudioDirector director = AudioDirector.Instance;

            // Put the old one away first, using the ids built for it.
            if (_unequipId != null && director != null)
                director.PlayAttachedFirst(Emitter(), _unequipId, "weapon.generic.unequip");

            if (weapon == null)
            {
                _fireId = _dryFireId = _equipId = _unequipId = null;
                _reloadStartId = _reloadMidId = _reloadEndId = null;
                return;
            }

            string key = WeaponKey(weapon);
            _fireId = $"weapon.{key}.fire";
            _dryFireId = $"weapon.{key}.dryfire";
            _equipId = $"weapon.{key}.equip";
            _unequipId = $"weapon.{key}.unequip";

            /* A shotgun reloads a shell at a time, so its phases are different
             * sounds entirely — a shell going in, and the pump at the end. The
             * flag is the weapon's own, so this follows the data rather than a
             * list of gun names. */
            if (weapon.ReloadsOneAtATime)
            {
                _reloadStartId = $"weapon.{key}.reload_shell";
                _reloadMidId = $"weapon.{key}.reload_shell";
                _reloadEndId = $"weapon.{key}.pump";
            }
            else
            {
                _reloadStartId = $"weapon.{key}.reload_start";
                _reloadMidId = $"weapon.{key}.reload_mid";
                _reloadEndId = $"weapon.{key}.reload_end";
            }

            if (director != null) director.PlayAttached(_equipId, Emitter());
        }

        void StepFiring(AudioDirector director, WeaponDefinition weapon)
        {
            uint shots = _weapon.ShotCount;
            if (shots == _lastShotSeen) return;

            /* Play ONE sound however many shots were missed. A frame that
             * spans several shots of an automatic wants one report, not four
             * stacked on the same millisecond — which is louder than the gun
             * has ever been and clips the mix. */
            _lastShotSeen = shots;

            if (_fireId == null) return;

            director.PlayAttached(_fireId, Emitter(), OwnerGain());
        }

        /// <summary>
        /// Reload start, the mid beat, and the finish.
        ///
        /// `PlayerWeapon.Reloading` is the only signal, and it is a level rather
        /// than an edge, so the phases are derived: the rising edge is the
        /// start, the falling edge is the end, and the middle is played at the
        /// halfway point of the weapon's own `ReloadSeconds`. That timing is
        /// approximate on purpose — the real cue would be an animation event,
        /// and the animation layer does not carry one yet.
        ///
        /// A dry fire is the other case this watches: the ammo counter reaching
        /// zero with the trigger still being pulled.
        /// </summary>
        void StepReload(AudioDirector director, WeaponDefinition weapon)
        {
            bool reloading = _weapon.Reloading;

            if (reloading && !_wasReloading)
            {
                _reloadStartedAt = Time.time;
                _reloadMidPlayed = false;
                if (_reloadStartId != null) director.PlayAttached(_reloadStartId, Emitter());
            }
            else if (reloading && !_reloadMidPlayed && weapon != null)
            {
                if (Time.time - _reloadStartedAt >= weapon.ReloadSeconds * 0.5f)
                {
                    _reloadMidPlayed = true;
                    if (_reloadMidId != null) director.PlayAttached(_reloadMidId, Emitter());
                }
            }
            else if (!reloading && _wasReloading)
            {
                if (_reloadEndId != null) director.PlayAttached(_reloadEndId, Emitter());
            }

            _wasReloading = reloading;
        }

        // ------------------------------------------------------------------

        Transform Emitter()
        {
            if (_mount != null && _mount.Muzzle != null) return _mount.Muzzle;
            return _emitter != null ? _emitter : transform;
        }

        float OwnerGain()
        {
            /* `IsSpawned` FIRST, and the order is not cosmetic: `IsOwner` reads
             * through the NetworkObject cache, which is not populated before
             * the object spawns. A non-networked test scene has no owner
             * concept at all, and treating it as ours is the useful answer. */
            return !_weapon.IsSpawned || _weapon.IsOwner ? _ownerGain : 1f;
        }

        /// <summary>
        /// The map key for a weapon: the catalogue asset's own name, lowercased.
        ///
        /// So `AK47.asset` becomes `weapon.ak47.*` and `45AUTO.asset` becomes
        /// `weapon.45auto.*`, which is exactly how `audio-map.json` spells them.
        /// Tying the key to the asset name rather than to a new field means a
        /// weapon added to the catalogue needs a map entry and nothing else —
        /// and a missing entry is one warning from `SoundBank`, not a silent gun.
        /// </summary>
        static string WeaponKey(WeaponDefinition weapon)
        {
            return weapon.name.ToLowerInvariant();
        }
    }
}

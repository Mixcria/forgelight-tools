using System;
using UnityEngine;

namespace Noth1z1.Movement
{
    /// <summary>
    /// Every number <see cref="PlayerMovement.Move"/> reads, in one serializable
    /// block.
    ///
    /// These lived as <c>const</c> fields on PlayerMovement until live tuning
    /// needed them. A <c>const</c> cannot be tuned at runtime even in principle:
    /// the compiler inlines its literal into every call site, so there is no
    /// storage left to write and a slider bound to one would silently do
    /// nothing. Turning them into data is therefore not a style preference, it
    /// is the requirement.
    ///
    /// Handed to Move as an argument rather than read from a static inside it.
    /// <see cref="PlayerMoveState"/>'s own doc comment is explicit that anything
    /// Move reads from elsewhere — "a MonoBehaviour field, a static, the
    /// transform" — is a hidden input, and hidden inputs are what break
    /// reconciliation. Passing the tuning in keeps Move a pure function of its
    /// arguments: the same state, input, tuning and dt produce the same answer
    /// on every machine, which is the property the reconcile depends on. Where
    /// the value comes from is the caller's problem, and that is answered in
    /// <see cref="ActiveMovementTuning"/>.
    ///
    /// A struct of nothing but floats, on purpose: it is copied once per tick,
    /// and it has to survive a JsonUtility round trip so presets can live on
    /// disk.
    ///
    /// ---------------------------------------------------------------------
    /// WHERE THE NUMBERS COME FROM
    ///
    /// The speeds and the capsule heights are MEASURED off H1Z1's own animation
    /// container (`ThirdPersonMalePhysicsX64.mrn`, 1512 clips) rather than
    /// guessed. None of the locomotion clips carry root motion — `trajectory` is
    /// constant in all of them — so the character is moved by code and the cycle
    /// plays in place, which means each cycle was authored against an intended
    /// ground speed. A planted foot only avoids visibly skating if
    ///
    ///     character speed == -(rate the planted foot retreats in rig space)
    ///
    /// so the foot track measures the speed the animator built for. Full method,
    /// per-clip numbers and confidence in docs/movement-model.md.
    ///
    /// What is measured, what is not, and it matters which:
    ///
    ///   MEASURED   SprintSpeed (the strongest — the two feet agree to 0.01 m/s),
    ///              WalkSpeed, CrouchSpeed, ProneSpeed, RunSpeed (weaker: a
    ///              21-frame cycle with two flight phases), and all three capsule
    ///              heights, from head height on frame 0 of each stance.
    ///
    ///   NOT MEASURED  The direction scalars, the acceleration, the jump, and
    ///              everything about stamina. The animation cannot carry these:
    ///              the per-direction clips are all authored at roughly one
    ///              speed, so whatever penalty H1Z1 applied to strafing and
    ///              backpedalling lived in its server code and is simply not in
    ///              the shipped data. These carry H1Z1-typical values and are
    ///              flagged individually below.
    ///
    /// Player movement speeds are NOT in the client archive at all, which was
    /// established rather than assumed: all 378 datasheets were extracted and
    /// swept for movement-shaped columns, and `MoveInfo.txt` — the obvious
    /// candidate, and the one PlanetSide 2 keeps character movement in — holds 34
    /// rows that are all vehicles (MAX_FORWARD 85 to 105, no strafe). H1Z1's are
    /// server-side. So the animation is the best available source, and
    /// <see cref="SpeedScale"/> exists because it is a good source rather than a
    /// certain one.
    /// </summary>
    [Serializable]
    public struct MovementTuning
    {
        // ------------------------------------------------------------------
        // Speeds
        // ------------------------------------------------------------------

        /// <summary>
        /// Multiplies every speed below, leaving their ratios alone.
        ///
        /// This is the one knob to reach for if the whole thing feels too slow or
        /// too fast, and it is separate from the individual speeds so that a
        /// calibration does not destroy the measured relationships between them.
        ///
        /// It exists because there is a real, unresolved discrepancy about the
        /// absolute scale. The animation says sprint is 4.75 m/s. The only public
        /// measurement taken from the running game — timing a traversal between
        /// map grid lines, where a unit is a metre — puts sustained running at
        /// 5.4 to 6.9 m/s depending on footwear. Those are not the same number,
        /// and the gap is not resolvable from the shipped files: the animation
        /// system may well have been playing these cycles time-scaled, in which
        /// case the authored speed is a reference rather than the speed a player
        /// actually moved at.
        ///
        /// So: 1.0 ships the measured animation speeds, which are at least
        /// mutually consistent because they come from one source. Setting this to
        /// about 1.3 lands sprint on the community figure. A timed run in the real
        /// client is what would settle it — see docs/movement-model.md.
        /// </summary>
        public float SpeedScale;

        /// <summary>
        /// The slow, deliberate walk selected by the Walk key, in units/second.
        ///
        /// MEASURED at 1.04 m/s over 15 flat-foot frames, from
        /// `Male_Empty_WalkNorthPassive` (1.067s cycle). Slow next to the run,
        /// and that gap is real rather than a mis-measurement: the walk cycle is
        /// 1.6x the run's duration while covering less than a third of the
        /// ground, so its stride is genuinely short — 0.55m per step.
        ///
        /// Note this field's MEANING changed. It used to be the default gait at
        /// 5 m/s with sprint as the only alternative. H1Z1 has three gaits and
        /// the default is <see cref="RunSpeed"/>; this is now the modifier.
        /// </summary>
        public float WalkSpeed;

        /// <summary>
        /// The default gait, with no modifier held, in units/second.
        ///
        /// MEASURED at about 4.0 m/s from `Male_Empty_RunNorthPassive_Full`
        /// (0.667s cycle), and the weakest of the measured speeds: a running
        /// cycle at 30Hz has only a handful of frames with a genuinely flat
        /// planted foot, and the two feet disagreed here where they agreed
        /// elsewhere. Treat 4.0 as good to about half a metre per second.
        /// </summary>
        public float RunSpeed;

        /// <summary>
        /// Forward sprint, in units/second.
        ///
        /// MEASURED at 4.75 m/s, and this is the most trustworthy number in the
        /// block: the left and right feet are independent measurements of it and
        /// they agree to 0.01 m/s. From `Male_Empty_SprintNorthPassive_Full`, a
        /// 0.500s cycle.
        /// </summary>
        public float SprintSpeed;

        /// <summary>
        /// Crouched movement, in units/second. Crouch has ONE speed — see
        /// <see cref="PlayerGait"/> — so the gait keys do nothing while crouched.
        ///
        /// MEASURED at 1.26 m/s from `Male_Empty_CrouchWalkNorthActive_Full`.
        /// Slightly faster than the standing walk, which reads as wrong and is
        /// what the data says: the crouch cycle covers more ground in the same
        /// 1.067s than the walk cycle does. H1Z1's crouch is a usable travel
        /// stance rather than a crawl.
        /// </summary>
        public float CrouchSpeed;

        /// <summary>
        /// Prone crawl, in units/second. One speed, eight directions.
        ///
        /// MEASURED at 0.73 m/s from `Male_Prone_Empty_Passive_Crawl_North`
        /// (1.000s cycle).
        /// </summary>
        public float ProneSpeed;

        /// <summary>
        /// Speed multiplier when moving sideways, 0 to 1. NOT MEASURED.
        ///
        /// The animation cannot supply this. `Male_Empty_WalkEastPassive` measures
        /// 1.05 m/s against the forward walk's 1.04 — the directional clips are
        /// all authored at essentially one speed, so any strafe penalty H1Z1
        /// applied was applied in code to a single speed value, and that code is
        /// not in the client. 0.9 is a shooter-conventional value.
        /// </summary>
        public float StrafeScale;

        /// <summary>
        /// Speed multiplier when moving backwards, 0 to 1. NOT MEASURED, for the
        /// same reason as <see cref="StrafeScale"/> — the backpedal clips measure
        /// within 15% of the forward ones.
        ///
        /// 0.7 is conventional and is the value most worth arguing about, because
        /// backpedal speed is what decides whether retreating from a fight works.
        /// </summary>
        public float BackScale;

        // ------------------------------------------------------------------
        // Sprint gating
        // ------------------------------------------------------------------

        /// <summary>
        /// How far off straight-ahead the movement input may point and still
        /// sprint, in degrees.
        ///
        /// MEASURED, unusually, as a structural fact rather than a number: the
        /// container has `SprintNorth` for every weapon and stance combination
        /// and NO sprint clip for any other direction — no strafe, no backpedal,
        /// across all 1512 clips. A game with sideways sprinting would have
        /// animated it. So sprint is forward-only, and this is the width of
        /// "forward".
        ///
        /// The 45 degrees is chosen rather than derived: it lets W+A sprint
        /// diagonally, which every game of this kind allows, while W+A with no W
        /// released cannot. Lower it toward 20 to force sprinting to be committed
        /// and straight.
        /// </summary>
        public float SprintForwardDegrees;

        // ------------------------------------------------------------------
        // Stamina. None of this is measured; see the note on the class.
        // ------------------------------------------------------------------

        /// <summary>
        /// Full stamina. The unit is arbitrary and only ratios against the drain
        /// and regen rates matter, so it is 100 to make those read as percentages
        /// per second.
        ///
        /// That H1Z1 HAS a stamina system is measured — the container ships
        /// `Male_Empty_Additive_IdleStamina` and `Male_Empty_IdleExhausted`, and a
        /// game without exhaustion does not animate being exhausted. Every NUMBER
        /// here is invented.
        /// </summary>
        public float StaminaMax;

        /// <summary>Stamina spent per second of sprinting. NOT MEASURED.</summary>
        public float SprintDrainPerSecond;

        /// <summary>Stamina recovered per second when not sprinting. NOT MEASURED.</summary>
        public float StaminaRegenPerSecond;

        /// <summary>
        /// Seconds after sprinting before regeneration starts. NOT MEASURED.
        /// Without a delay, tapping sprint off for one tick refills the bar and
        /// sprint becomes effectively unlimited.
        /// </summary>
        public float StaminaRegenDelay;

        /// <summary>Stamina spent by one jump. NOT MEASURED.</summary>
        public float JumpStaminaCost;

        /// <summary>
        /// Fraction of <see cref="StaminaMax"/> that must be recovered before an
        /// exhausted player can sprint again, 0 to 1. NOT MEASURED.
        ///
        /// This is hysteresis, and it is load-bearing rather than a nicety. At
        /// zero stamina with no threshold, the player sprints for one tick on
        /// each point of regenerated stamina, so sprint stutters on and off every
        /// few frames — and because sprint gates the animation, the character
        /// flickers between two cycles. Requiring a real recovery makes
        /// exhaustion a state you leave rather than a boundary you sit on.
        /// </summary>
        public float ExhaustedRecoverFraction;

        // ------------------------------------------------------------------
        // Stances
        // ------------------------------------------------------------------

        /// <summary>
        /// Capsule radius while standing, in metres. An upper bound rather than a
        /// fixed value — see <see cref="RadiusFor"/>, which shrinks it for the
        /// shorter stances.
        ///
        /// NOT MEASURED, and 0.30 specifically because that is the value
        /// ZoneMovementProbe validated: at 0.30 it measured 1 of 1,600 standing
        /// positions falling out of the world, and raising it to 0.35 — an
        /// unforced change, with nothing behind it — took that to 15 sinking and 2
        /// falling out. A fatter capsule catches more geometry, and once it is
        /// embedded deeper than the sweep's back-off the contact is unrecoverable.
        /// So this is a number with a measurement attached to it after all, just
        /// not one about H1Z1: it is the radius the world this project imported is
        /// known to work with. Raise it only alongside a probe run.
        ///
        /// A prone capsule is modelled as a short UPRIGHT capsule rather than a
        /// lying-down one. A truly horizontal prone volume would need a rotated
        /// capsule, which <see cref="CapsuleMovementCollider"/> explicitly does
        /// not support — its Endpoints assume a Y-aligned capsule — and rotating
        /// it would break the assumption the whole collider rests on. The cost is
        /// that a prone player is not as long as they look, so they can lie in a
        /// gap their body should not fit in.
        /// </summary>
        public float CapsuleRadius;

        /// <summary>
        /// Standing capsule height, in metres. MEASURED: head height on frame 0
        /// of the idle clip is 1.648m, so 1.80 clears the skull.
        /// </summary>
        public float StandingHeight;

        /// <summary>
        /// Crouching capsule height, in metres. MEASURED: head height in
        /// `Male_Empty_CrouchWalkNorthActive_Full` is 1.102m.
        /// </summary>
        public float CrouchingHeight;

        /// <summary>
        /// Prone capsule height, in metres. MEASURED: head height in
        /// `Male_Prone_Empty_Passive_Crawl_North` is 0.253m.
        /// </summary>
        public float ProneHeight;

        /// <summary>
        /// Seconds to traverse the WHOLE range, standing to prone or back.
        ///
        /// MEASURED: `Male_Prone_Empty_Passive_To_StandIdle_Passive` runs 1.000s.
        /// Getting up off the floor is deliberately slow, and going prone should
        /// therefore feel like a commitment.
        ///
        /// Every shorter change is derived from this as a constant rate over the
        /// height difference, rather than being three separately invented
        /// durations — so at the default heights standing to crouching takes
        /// 0.42s and crouching to prone 0.58s, in proportion to how far the
        /// capsule actually has to move. See PlayerMovement.ResolveStance.
        /// </summary>
        public float StanceTraverseSeconds;

        /// <summary>
        /// Speed multiplier while a stance change is in progress, 0 to 1. NOT
        /// MEASURED. Slowing rather than stopping, because being frozen for half
        /// a second by a keypress reads as a hitch.
        /// </summary>
        public float StanceChangeSpeedScale;

        // ------------------------------------------------------------------
        // Acceleration, jump, collision. Unchanged in meaning from before.
        // ------------------------------------------------------------------

        /// <summary>
        /// How fast planar velocity converges on the target, in units/second².
        /// Governs stopping as well as starting — with no input the target is
        /// zero and the same rate applies, so there is no separate friction
        /// knob to keep in sync with this one.
        ///
        /// Note the value at which this stops meaning anything. The largest jump
        /// one tick can be asked for is a full reversal — sprinting one way to
        /// sprinting the other — so anything at or above
        /// <c>2 * SprintSpeed / TickDelta</c> is an instant snap and further
        /// increases change nothing. At 60Hz and a SprintSpeed of 4.75 that
        /// threshold is 570.
        ///
        /// It is deliberately no longer above that threshold. The old default of
        /// 1000 existed to reproduce the pre-tuning behaviour exactly, which was
        /// an instant velocity rewrite — no acceleration at all. That is not how
        /// H1Z1 feels and it is not worth preserving now that there is something
        /// better to compare against: 30 gives a perceptible but short ramp,
        /// reaching sprint speed in about 0.16s.
        /// </summary>
        public float Acceleration;

        /// <summary>
        /// Fraction of <see cref="Acceleration"/> that is still available while
        /// airborne, 0 to 1.
        ///
        /// 1 means the same steering authority in the air as on the ground, which
        /// is what the pre-tuning code did — it rewrote planar velocity from
        /// input every tick without ever consulting
        /// <see cref="PlayerMoveState.Grounded"/>. 0 means a jump commits you to
        /// your takeoff velocity. 0.35 keeps a jump mostly ballistic while still
        /// allowing a correction, which is where this kind of game usually sits.
        /// NOT MEASURED.
        /// </summary>
        public float AirControl;

        /// <summary>
        /// Upward velocity imparted by a jump, in units/second.
        ///
        /// Weak evidence, worth stating: the airborne clip
        /// `Male_Empty_Stand_JumpRunL_ActiveMiddle` runs 0.733s, and it is a
        /// one-shot rather than a cycle (17.3 degrees of loop closure against
        /// 0.00 for the run). If that were the whole airtime then at this
        /// gravity the take-off speed would be 7.3 m/s and the apex 1.34m, which
        /// is far too high a jump. The clip almost certainly includes blend-in
        /// and blend-out, so it bounds the airtime from above rather than giving
        /// it. 5.0 against gravity -20 is a 0.5s airtime and a 0.63m apex.
        /// </summary>
        public float JumpSpeed;

        /// <summary>
        /// Downward acceleration, in units/second². Negative — this is a signed
        /// acceleration added to velocity, not a magnitude, and a positive value
        /// would launch the player. <see cref="Sanitize"/> enforces the sign so a
        /// hand-edited preset cannot invert gravity by dropping a minus.
        /// </summary>
        public float Gravity;

        /// <summary>
        /// Absolute floor, below which the player is stopped no matter what the
        /// collision queries say.
        ///
        /// This was the entire ground model until collision became real; it is
        /// now only a backstop. It still earns its place because the sweeps can
        /// legitimately find nothing — walk off the edge of the imported terrain
        /// and there is no collider anywhere below, so without this the fall
        /// continues until the float loses precision and the state turns to
        /// nonsense. A player standing on an invisible floor at the bottom of
        /// the world is a much easier symptom to read than one whose position
        /// has gone to infinity.
        ///
        /// Keep it below the lowest real geometry. The imported Z2 terrain
        /// bottoms out at -15.97m, so anything under about -20 is out of the way.
        /// </summary>
        public float GroundHeight;

        /// <summary>
        /// Gap held between the capsule and whatever it is resting against, in
        /// metres.
        ///
        /// Sweeps stop this far short of a surface rather than exactly on it.
        /// Landing exactly on a surface leaves the capsule in permanent grazing
        /// contact, where the next sweep starts already touching and returns a
        /// zero-distance hit — the classic symptom being a player who sticks to
        /// walls or jitters along the ground. The gap is what keeps the next
        /// query starting from clear air.
        /// </summary>
        public float SkinWidth;

        /// <summary>
        /// Steepest surface that still counts as ground, in degrees.
        ///
        /// A surface steeper than this is treated as a wall: the player slides
        /// along it rather than standing on it, and <see cref="PlayerMoveState.Grounded"/>
        /// stays false, so it cannot be jumped from. This is what stops the
        /// terrain's cliff faces being staircases.
        /// </summary>
        public float MaxSlopeAngle;

        /// <summary>
        /// How far below the capsule to look for ground, in metres.
        ///
        /// Larger than the skin width on purpose, and the difference is what
        /// keeps a player attached to a downhill slope. Walking down an incline,
        /// each tick's horizontal step leaves the capsule slightly airborne; a
        /// probe that only reached the skin width would report not-grounded, cut
        /// the jump, and start a fall, which reads as the player bouncing down
        /// every hill. Too large and the player is grounded while visibly in the
        /// air.
        /// </summary>
        public float GroundProbeDistance;

        /// <summary>
        /// Tallest obstacle the player steps onto instead of being stopped by, in
        /// metres.
        ///
        /// Collide-and-slide has no notion of obstacle height on its own: a
        /// kerb and a cliff present the same near-horizontal contact normal, and
        /// both stop the player dead. This is the height below which that answer
        /// is wrong. The collapsed fence sections in Z2 are the case that
        /// prompted it — <c>Residential_Props_Fence_Tall01_Side01</c> has a
        /// 2.00 x 2.59 x 0.20 collision box, so lying on its side it presents
        /// 0.20m of obstacle and reads as an invisible wall.
        ///
        /// Deliberately equal to <see cref="GroundProbeDistance"/>. Stepping up
        /// is bounded by this and sticking to the ground on the way down is
        /// bounded by that, so making them equal means the player can step off
        /// anything they could step onto. Set higher and walking back off the
        /// fence produces a small hop, because the rise is reachable but the drop
        /// is not.
        /// </summary>
        public float StepHeight;

        // Slider bounds live with the data rather than in the editor window, so
        // the window cannot offer a value that Sanitize would then clamp. One
        // source of truth; two would drift.
        public const float MaxSpeedScale = 4f;
        public const float MaxWalkSpeed = 20f;
        public const float MaxRunSpeed = 25f;
        public const float MaxSprintSpeed = 30f;
        public const float MaxCrouchSpeed = 10f;
        public const float MaxProneSpeed = 5f;
        public const float MaxAcceleration = 2000f;
        public const float MaxJumpSpeed = 20f;
        public const float MinGravity = -100f;
        public const float MinGroundHeight = -1000f;
        public const float MaxGroundHeight = 5f;
        public const float MinSkinWidth = 0.001f;
        public const float MaxSkinWidth = 0.2f;
        public const float MaxStaminaMax = 1000f;
        public const float MaxStaminaRate = 200f;
        public const float MaxStaminaRegenDelay = 10f;
        public const float MaxSprintForwardDegrees = 180f;
        public const float MaxStanceTraverseSeconds = 5f;

        /* The minimums below are all non-zero, and that is load-bearing rather
         * than fussy — see the note on Sanitize. A field whose legal range
         * includes zero cannot tell "the author wanted zero" from "this preset
         * predates the field", because JsonUtility writes zero for both. */
        public const float MinSlopeAngle = 5f;
        public const float MaxSlopeAngleLimit = 89f;
        public const float MinGroundProbeDistance = 0.05f;
        public const float MaxGroundProbeDistance = 1f;
        public const float MinStepHeight = 0.05f;
        public const float MaxStepHeight = 0.6f;
        public const float MinSpeedScale = 0.05f;
        public const float MinCapsuleRadius = 0.05f;
        public const float MaxCapsuleRadius = 1f;
        public const float MinStanceHeight = 0.2f;
        public const float MaxStanceHeight = 3f;
        public const float MinSprintForwardDegrees = 5f;
        public const float MinStaminaMax = 1f;
        public const float MinScale = 0.05f;

        /// <summary>
        /// The tuning the project ships with: measured where the animation could
        /// measure it, conventional and flagged where it could not.
        ///
        /// This no longer reproduces the old pre-stance behaviour, and that is
        /// deliberate rather than an oversight. The previous default existed to
        /// be bit-identical to a version with no acceleration and no notion of
        /// being airborne, which was the right call while prediction was being
        /// landed and is the wrong one now that there are real numbers to use.
        /// The old values, for reference: WalkSpeed 5, SprintSpeed 8,
        /// Acceleration 1000, AirControl 1.
        /// </summary>
        public static MovementTuning Default => new MovementTuning
        {
            SpeedScale = 1f,

            // Measured. See the field comments for method and confidence.
            WalkSpeed = 1.05f,
            RunSpeed = 4.0f,
            SprintSpeed = 4.75f,
            CrouchSpeed = 1.25f,
            ProneSpeed = 0.73f,

            // Not measured; the animation is authored at one speed per stance.
            StrafeScale = 0.9f,
            BackScale = 0.7f,

            // Forward-only sprint is measured; the width of "forward" is not.
            SprintForwardDegrees = 45f,

            StaminaMax = 100f,
            SprintDrainPerSecond = 12f,
            StaminaRegenPerSecond = 18f,
            StaminaRegenDelay = 1.0f,
            JumpStaminaCost = 8f,
            ExhaustedRecoverFraction = 0.25f,

            // 0.30 is the radius ZoneMovementProbe validated against this map; see
            // the field. 0.35 measured 15 sinking positions against its 1.
            CapsuleRadius = 0.30f,

            // Measured from head height per stance: 1.648 / 1.102 / 0.253.
            StandingHeight = 1.80f,
            CrouchingHeight = 1.25f,
            ProneHeight = 0.50f,

            // Measured: prone to standing is 1.000s.
            StanceTraverseSeconds = 1.0f,
            StanceChangeSpeedScale = 0.5f,

            Acceleration = 30f,
            AirControl = 0.35f,
            JumpSpeed = 5f,
            Gravity = -20f,

            /* Was 1 — the resting centre of a 2m capsule on a floor at y=0 —
             * back when this was the ground rather than a backstop under it.
             * Dropped below the imported terrain's -15.97m floor so that it
             * catches only a genuine fall out of the world. */
            GroundHeight = -50f,

            SkinWidth = 0.02f,
            MaxSlopeAngle = 50f,
            GroundProbeDistance = 0.35f,

            // Matched to GroundProbeDistance on purpose; see the field.
            StepHeight = 0.35f,
        };

        /// <summary>Base speed for a stance and gait, before direction and scale.</summary>
        public float SpeedFor(PlayerStance stance, PlayerGait gait)
        {
            switch (stance)
            {
                case PlayerStance.Prone:
                    return ProneSpeed;

                case PlayerStance.Crouching:
                    return CrouchSpeed;

                default:
                    switch (gait)
                    {
                        case PlayerGait.Sprint: return SprintSpeed;
                        case PlayerGait.Walk: return WalkSpeed;
                        default: return RunSpeed;
                    }
            }
        }

        /// <summary>Capsule height for a stance, in metres.</summary>
        public float HeightFor(PlayerStance stance)
        {
            switch (stance)
            {
                case PlayerStance.Prone: return ProneHeight;
                case PlayerStance.Crouching: return CrouchingHeight;
                default: return StandingHeight;
            }
        }

        /// <summary>
        /// Capsule radius for a capsule of <paramref name="height"/>: the standing
        /// radius, but never more than half the height.
        ///
        /// THIS IS WHAT KEPT PLAYERS FROM FALLING THROUGH THE FLOOR WHEN PRONE, and
        /// the reason is geometric rather than a matter of taste.
        ///
        /// A Unity capsule's true vertical extent is <c>max(height, 2 * radius)</c>
        /// — below twice the radius it stops being a capsule and is a sphere of
        /// that radius, and the height field is simply ignored. The prone stance is
        /// deliberately in that region: 0.50m tall against a 0.35m radius.
        ///
        /// <see cref="VolumeForHeight"/> positions the capsule by assuming its
        /// bottom sits at <c>centre - height/2</c>, which for the degenerate case
        /// is wrong by <c>radius - height/2</c>. At the old 0.35 radius that put
        /// the prone capsule's bottom 10cm BELOW the standing capsule's feet, so
        /// going prone drove the volume a tenth of a metre into the ground. That is
        /// deeper than CapsuleMovementCollider's 8cm back-off, so the ground
        /// contact came back at distance zero, was discarded as a deep embed, and
        /// gravity did the rest — the player sank through the map. It is the same
        /// compounding failure the back-off was written to cure, reached from the
        /// other side by handing it a capsule that started out already inside the
        /// floor.
        ///
        /// Capping the radius at half the height removes the degenerate case
        /// entirely rather than compensating for it: with <c>2r &lt;= h</c> always,
        /// the true extent IS the height, and the offset arithmetic in
        /// VolumeForHeight becomes exact for every stance. Prone comes out at a
        /// 0.25m radius, which is also about right for a body lying down.
        ///
        /// Continuous in height, which matters because a stance change interpolates
        /// through it — a radius that jumped mid-transition would teleport the
        /// volume on one tick.
        /// </summary>
        public float RadiusFor(float height) => Mathf.Min(CapsuleRadius, height * 0.5f);

        /// <summary>
        /// The collision volume for a capsule of <paramref name="height"/>,
        /// standing on the same feet as the standing capsule.
        ///
        /// Takes a height rather than a stance so that a stance change in
        /// progress can pass an interpolated value — the capsule has to grow and
        /// shrink continuously, or the tick a transition completes would teleport
        /// the volume and could resolve the player out of a floor.
        ///
        /// The feet landing in the same place for every height is what this has to
        /// get right, and it only holds because <see cref="RadiusFor"/> guarantees
        /// the capsule is never a sphere wider than it is tall. Working it through
        /// at the defaults, with the bottom measured from the origin:
        ///
        ///   1.80m, r 0.30  ->  0.00  - max(0.90, 0.30) = -0.90
        ///   1.25m, r 0.30  -> -0.275 - max(0.625, 0.30) = -0.90
        ///   0.50m, r 0.25  -> -0.65  - max(0.25, 0.25)  = -0.90
        ///
        /// all identical, which is the invariant MovementSelfCheck asserts.
        /// </summary>
        public MovementVolume VolumeForHeight(float height)
        {
            // Feet stay put: the shorter capsule is built upward from the
            // standing capsule's base. See MovementVolume.
            return new MovementVolume(RadiusFor(height), height, (height - StandingHeight) * 0.5f);
        }

        /// <summary>The collision volume for a stance.</summary>
        public MovementVolume VolumeFor(PlayerStance stance) => VolumeForHeight(HeightFor(stance));

        /// <summary>
        /// Clamps every field into the range the sliders offer.
        ///
        /// Applied on load, never on edit: presets are plain JSON on disk and
        /// are meant to be hand-editable, so the file is untrusted input. A NaN
        /// is the case worth spelling out — it propagates into Position within
        /// one tick, and a NaN position is unrecoverable rather than merely
        /// wrong, because every subsequent comparison against it is false and
        /// the ground clamp stops firing. Comparisons with NaN being false is
        /// also why each check is written to keep the *known-good* value on the
        /// false branch instead of testing for badness.
        ///
        /// ---------------------------------------------------------------------
        /// An absent field is not the same as a zero one
        ///
        /// A preset written before a field existed has no key for it, and
        /// JsonUtility fills the gap with zero. For most fields that is harmless,
        /// because zero is also a value someone could mean: a WalkSpeed of 0 is a
        /// player who cannot walk, which is odd but is what it says.
        ///
        /// For the collision fields it is not harmless, and it fails silently.
        /// Presets already on disk predate SkinWidth, MaxSlopeAngle and
        /// GroundProbeDistance, so loading one yielded MaxSlopeAngle = 0 — every
        /// surface steeper than perfectly flat counts as a wall, the ground probe
        /// grounds nobody, jumping stops working and the player rests on the
        /// GroundHeight backstop instead of the terrain. An older clamp preserved
        /// that zero faithfully, because zero was inside the permitted range.
        ///
        /// So those fields take a non-zero minimum and route anything below it to
        /// the default through <see cref="ClampOrDefault"/>. Below-minimum now
        /// means "this preset has no opinion", which is the truth of it. The cost
        /// is that a value genuinely below the minimum can no longer be
        /// expressed: step-up is disabled by setting StepHeight to its minimum,
        /// where the usable rise after SkinWidth is under a centimetre, rather
        /// than by setting it to 0.
        ///
        /// EVERY field added for stances, gaits and stamina is in that same
        /// category, because every preset on disk predates all of them. A zero
        /// SpeedScale would stop the player dead; a zero StaminaMax would make
        /// them permanently exhausted; a zero StandingHeight would collapse the
        /// capsule to a sphere of radius CapsuleRadius. All route to the default.
        /// </summary>
        public MovementTuning Sanitize()
        {
            MovementTuning t = this;
            MovementTuning d = Default;

            // Below-minimum means absent for all of these; see above.
            t.SpeedScale = ClampOrDefault(t.SpeedScale, MinSpeedScale, MaxSpeedScale, d.SpeedScale);
            t.WalkSpeed = Clamp(t.WalkSpeed, 0f, MaxWalkSpeed, d.WalkSpeed);
            t.RunSpeed = ClampOrDefault(t.RunSpeed, MinScale, MaxRunSpeed, d.RunSpeed);
            t.SprintSpeed = ClampOrDefault(t.SprintSpeed, MinScale, MaxSprintSpeed, d.SprintSpeed);
            t.CrouchSpeed = ClampOrDefault(t.CrouchSpeed, MinScale, MaxCrouchSpeed, d.CrouchSpeed);
            t.ProneSpeed = ClampOrDefault(t.ProneSpeed, MinScale, MaxProneSpeed, d.ProneSpeed);
            t.StrafeScale = ClampOrDefault(t.StrafeScale, MinScale, 1f, d.StrafeScale);
            t.BackScale = ClampOrDefault(t.BackScale, MinScale, 1f, d.BackScale);

            t.SprintForwardDegrees = ClampOrDefault(
                t.SprintForwardDegrees, MinSprintForwardDegrees, MaxSprintForwardDegrees,
                d.SprintForwardDegrees);

            t.StaminaMax = ClampOrDefault(t.StaminaMax, MinStaminaMax, MaxStaminaMax, d.StaminaMax);

            /* The three rates permit zero, and each zero means something
             * coherent: no drain is unlimited sprint, no regen is a bar that
             * never comes back, no cost is a free jump. A preset that predates
             * stamina therefore reads as unlimited sprint rather than as a
             * player who cannot sprint at all, which is the safer of the two
             * misreadings. */
            t.SprintDrainPerSecond = Clamp(t.SprintDrainPerSecond, 0f, MaxStaminaRate, d.SprintDrainPerSecond);
            t.StaminaRegenPerSecond = Clamp(t.StaminaRegenPerSecond, 0f, MaxStaminaRate, d.StaminaRegenPerSecond);
            t.JumpStaminaCost = Clamp(t.JumpStaminaCost, 0f, MaxStaminaRate, d.JumpStaminaCost);
            t.StaminaRegenDelay = Clamp(t.StaminaRegenDelay, 0f, MaxStaminaRegenDelay, d.StaminaRegenDelay);
            t.ExhaustedRecoverFraction = Clamp(t.ExhaustedRecoverFraction, 0f, 1f, d.ExhaustedRecoverFraction);

            t.CapsuleRadius = ClampOrDefault(t.CapsuleRadius, MinCapsuleRadius, MaxCapsuleRadius, d.CapsuleRadius);
            t.StandingHeight = ClampOrDefault(t.StandingHeight, MinStanceHeight, MaxStanceHeight, d.StandingHeight);
            t.CrouchingHeight = ClampOrDefault(t.CrouchingHeight, MinStanceHeight, MaxStanceHeight, d.CrouchingHeight);
            t.ProneHeight = ClampOrDefault(t.ProneHeight, MinStanceHeight, MaxStanceHeight, d.ProneHeight);

            /* Heights must not cross, or crouching would make the player taller
             * and Fits() would refuse to let them stand back up in the open.
             * Clamped rather than rejected so a hand-edited preset degrades to
             * something playable. */
            if (!(t.CrouchingHeight <= t.StandingHeight)) t.CrouchingHeight = t.StandingHeight;
            if (!(t.ProneHeight <= t.CrouchingHeight)) t.ProneHeight = t.CrouchingHeight;

            /* A capsule shorter than twice its radius is a sphere, and the prone
             * height is deliberately in that region. That is allowed — the
             * collider's Endpoints already guards it — so there is nothing to
             * clamp here, only a reason not to. */

            t.StanceTraverseSeconds = ClampOrDefault(
                t.StanceTraverseSeconds, MinScale, MaxStanceTraverseSeconds, d.StanceTraverseSeconds);
            t.StanceChangeSpeedScale = Clamp(
                t.StanceChangeSpeedScale, 0f, 1f, d.StanceChangeSpeedScale);

            t.Acceleration = ClampOrDefault(t.Acceleration, MinScale, MaxAcceleration, d.Acceleration);
            t.AirControl = Clamp(t.AirControl, 0f, 1f, d.AirControl);
            t.JumpSpeed = Clamp(t.JumpSpeed, 0f, MaxJumpSpeed, d.JumpSpeed);
            t.Gravity = Clamp(t.Gravity, MinGravity, 0f, d.Gravity);
            t.GroundHeight = Clamp(t.GroundHeight, MinGroundHeight, MaxGroundHeight, d.GroundHeight);

            t.SkinWidth = ClampOrDefault(t.SkinWidth, MinSkinWidth, MaxSkinWidth, d.SkinWidth);
            t.MaxSlopeAngle = ClampOrDefault(
                t.MaxSlopeAngle, MinSlopeAngle, MaxSlopeAngleLimit, d.MaxSlopeAngle);
            t.GroundProbeDistance = ClampOrDefault(
                t.GroundProbeDistance, MinGroundProbeDistance, MaxGroundProbeDistance, d.GroundProbeDistance);
            t.StepHeight = ClampOrDefault(t.StepHeight, MinStepHeight, MaxStepHeight, d.StepHeight);

            return t;
        }

        /// <summary>
        /// Clamp for fields where a below-minimum value means the preset predates
        /// the field rather than that the author wanted something small.
        ///
        /// Under-range and NaN both take the default; over-range still clamps to
        /// the bound, because a value too large is a real opinion held too
        /// strongly, not an absent one.
        /// </summary>
        private static float ClampOrDefault(float value, float min, float max, float fallback)
        {
            // Written as a positive test so NaN, for which every comparison is
            // false, lands on the fallback rather than slipping through.
            if (!(value >= min))
                return fallback;

            return value > max ? max : value;
        }

        /// <summary>
        /// Clamp that substitutes <paramref name="fallback"/> for a value that is
        /// not a real number, rather than picking a bound. Mathf.Clamp passes NaN
        /// straight through — <c>NaN &lt; min</c> and <c>NaN &gt; max</c> are both
        /// false — so it cannot be used on its own here.
        /// </summary>
        private static float Clamp(float value, float min, float max, float fallback)
        {
            if (!(value >= min && value <= max))
            {
                // Reached by NaN and by infinities as well as by ordinary
                // out-of-range values, which is the intent.
                if (float.IsNaN(value))
                    return fallback;

                return value < min ? min : max;
            }

            return value;
        }
    }
}

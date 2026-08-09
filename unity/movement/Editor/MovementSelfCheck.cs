using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using Noth1z1.Movement;
using UnityEditor;
using UnityEngine;

namespace Noth1z1.EditorTools
{
    /// <summary>
    /// Executable assertions for <see cref="PlayerMovement"/>, run from the menu
    /// or from batch mode, with the result written to
    /// <c>reports/movement-checks.json</c>.
    ///
    /// ---------------------------------------------------------------------
    /// WHY THIS IS NOT AN NUNIT TEST ASSEMBLY
    ///
    /// It should be, and it deliberately is not yet. NUnit tests have to live in
    /// an assembly with its own <c>.asmdef</c>, and an asmdef assembly CANNOT
    /// reference <c>Assembly-CSharp</c> — Unity's predefined assemblies are
    /// invisible to it. So a test assembly cannot see PlayerMovement while
    /// PlayerMovement lives where it lives, and the only fix is to give the
    /// movement code an asmdef of its own.
    ///
    /// That is a change to the whole project's assembly structure — CLAUDE.md
    /// records that there are no asmdefs and that everything compiles into one
    /// Assembly-CSharp — so it is the user's call rather than a detail to slip in
    /// alongside a movement change. It is recommended, and it is written up in
    /// docs/movement-model.md.
    ///
    /// Meanwhile the assertions themselves are the valuable part and none of them
    /// need NUnit: the movement function is pure, so a check is a call and a
    /// comparison. This file is what the project's own conventions already ask
    /// for — an editor script a running Editor can invoke from the menu, writing
    /// machine-readable numbers to reports/ rather than to the console.
    ///
    /// ---------------------------------------------------------------------
    /// WHAT IS BEING VERIFIED
    ///
    /// The world is a stub — an analytic plane, optionally with a ceiling — which
    /// is the whole reason <see cref="IMovementCollider"/> exists as an interface.
    /// These checks are about the movement RULES: which gait a given input
    /// resolves to, what the stance machine permits, whether stamina gates
    /// sprinting, and whether the function is deterministic. They are not about
    /// whether Unity's capsule cast works.
    ///
    /// Two of them are worth more than the rest:
    ///
    ///   FEET STAY PUT. Crouching must not move the capsule's base. If it does,
    ///   the player either sinks into the floor or is lifted off it and dropped,
    ///   and the symptom appears at every crouch on every surface.
    ///
    ///   REPLAY IS EXACT. Running the same inputs from the same state twice must
    ///   produce bit-identical results. That is the property reconciliation rests
    ///   on, and the one that cannot be checked by playing the game — a violation
    ///   shows up only as rubber-banding under latency.
    /// </summary>
    public static class MovementSelfCheck
    {
        private const string ReportPath = "reports/movement-checks.json";

        [MenuItem("Noth1z1/Movement/Run Self Check")]
        public static void RunFromMenu()
        {
            Report report = Run();

            if (report.Failed == 0)
            {
                Debug.Log($"[MovementSelfCheck] {report.Passed}/{report.Total} passed. " +
                          $"Wrote {ReportPath}.");
            }
            else
            {
                Debug.LogError($"[MovementSelfCheck] {report.Failed} of {report.Total} FAILED. " +
                               $"See {ReportPath}.\n" + report.FailureSummary());
            }
        }

        /// <summary>
        /// Batch entry point. Exits non-zero on failure so a script can gate on
        /// it: <c>-executeMethod Noth1z1.EditorTools.MovementSelfCheck.RunBatch</c>.
        /// </summary>
        public static void RunBatch()
        {
            Report report = Run();

            Debug.Log($"[MovementSelfCheck] {report.Passed}/{report.Total} passed, " +
                      $"{report.Failed} failed.");

            if (report.Failed > 0)
            {
                Debug.LogError(report.FailureSummary());
                EditorApplication.Exit(1);
                return;
            }

            EditorApplication.Exit(0);
        }

        // ------------------------------------------------------------------
        // The checks
        // ------------------------------------------------------------------

        public static Report Run()
        {
            var report = new Report();
            MovementTuning t = MovementTuning.Default;

            /* 60Hz, matching NetTestSceneBuilder.TickRate. Written as a literal
             * rather than read from Fish-Net's TimeManager because that is not
             * addressable from edit mode; if the project's tick rate ever moves,
             * the acceleration-dependent checks below want revisiting with it. */
            const float dt = 1f / 60f;

            CheckVolumes(report, t);
            CheckSpeeds(report, t, dt);
            CheckSprintGating(report, t, dt);
            CheckStances(report, t, dt);
            CheckJump(report, t, dt);
            CheckStamina(report, t, dt);
            CheckDeterminism(report, t, dt);
            CheckTuningSanitize(report);

            Write(report);
            return report;
        }

        private static void CheckSpeeds(Report r, MovementTuning t, float dt)
        {
            // Held forward for two seconds is far longer than the ramp, so the
            // planar speed should have settled on the gait's target.
            float run = Settle(t, dt, Input(0f, 1f));
            r.Near("run reaches RunSpeed", run, t.RunSpeed * t.SpeedScale, 0.02f);

            float walk = Settle(t, dt, Input(0f, 1f, walk: true));
            r.Near("walk modifier reaches WalkSpeed", walk, t.WalkSpeed * t.SpeedScale, 0.02f);

            float sprint = Settle(t, dt, Input(0f, 1f, sprint: true));
            r.Near("sprint reaches SprintSpeed", sprint, t.SprintSpeed * t.SpeedScale, 0.02f);

            // Direction scalars, measured against the run speed they modify.
            float back = Settle(t, dt, Input(0f, -1f));
            r.Near("backpedal applies BackScale", back, t.RunSpeed * t.SpeedScale * t.BackScale, 0.02f);

            float strafe = Settle(t, dt, Input(1f, 0f));
            r.Near("strafe applies StrafeScale", strafe, t.RunSpeed * t.SpeedScale * t.StrafeScale, 0.02f);

            // No input must come to a complete stop, not merely a slow drift.
            PlayerMoveState state = Spawn(t);
            state = Run(state, t, dt, Input(0f, 1f), 60);
            state = Run(state, t, dt, Input(0f, 0f), 120);
            r.Near("releasing input stops the player", Planar(state), 0f, 1e-4f);
        }

        private static void CheckSprintGating(Report r, MovementTuning t, float dt)
        {
            /* Sprint is forward-only, which is the structural finding from the
             * animation container: SprintNorth exists for every weapon and no
             * other sprint direction exists at all. Each of these asks for sprint
             * and must be given run. */
            float sideways = Settle(t, dt, Input(1f, 0f, sprint: true));
            r.Near("sprint refused sideways", sideways,
                   t.RunSpeed * t.SpeedScale * t.StrafeScale, 0.02f);

            float backwards = Settle(t, dt, Input(0f, -1f, sprint: true));
            r.Near("sprint refused backwards", backwards,
                   t.RunSpeed * t.SpeedScale * t.BackScale, 0.02f);

            // Just inside and just outside the arc, so the boundary is exercised
            // rather than assumed.
            float halfArc = t.SprintForwardDegrees * 0.5f * Mathf.Deg2Rad;
            var inside = Input(Mathf.Sin(halfArc), Mathf.Cos(halfArc), sprint: true);
            r.Near("sprint granted inside the arc", Settle(t, dt, inside),
                   t.SprintSpeed * t.SpeedScale * DirectionScaleOf(inside, t), 0.05f);

            float pastArc = (t.SprintForwardDegrees + 15f) * Mathf.Deg2Rad;
            var outside = Input(Mathf.Sin(pastArc), Mathf.Cos(pastArc), sprint: true);
            r.Near("sprint refused outside the arc", Settle(t, dt, outside),
                   t.RunSpeed * t.SpeedScale * DirectionScaleOf(outside, t), 0.05f);

            // Crouch and prone have one speed each, so sprint cannot apply.
            float crouchSprint = Settle(t, dt, Input(0f, 1f, sprint: true, stance: StanceRequest.Crouching),
                                        ticks: 240);
            r.Near("sprint refused while crouched", crouchSprint, t.CrouchSpeed * t.SpeedScale, 0.02f);

            float proneSprint = Settle(t, dt, Input(0f, 1f, sprint: true, stance: StanceRequest.Prone),
                                       ticks: 240);
            r.Near("sprint refused while prone", proneSprint, t.ProneSpeed * t.SpeedScale, 0.02f);
        }

        /// <summary>
        /// The capsule geometry itself, before any simulation runs.
        ///
        /// These are the checks whose absence let the prone fall-through ship. The
        /// stance tests below all ran a player on flat ground and passed, because
        /// the stub world and the movement code made the same wrong assumption
        /// about how tall a short capsule is. Asserting the geometry directly does
        /// not go through either of them.
        /// </summary>
        private static void CheckVolumes(Report r, MovementTuning t)
        {
            /* Every stance must put the capsule's base in the same place. This is
             * the invariant the whole stance design rests on: the origin never
             * moves, so a stance whose base sits lower is a stance that starts
             * inside the floor — and deeper than the collider's back-off means the
             * ground contact is discarded and the player sinks. Prone was 10cm low. */
            float standing = FeetOf(Spawn(t), t, PlayerStance.Standing);
            r.Near("crouching capsule base matches standing",
                   FeetOf(Spawn(t), t, PlayerStance.Crouching), standing, 1e-4f);
            r.Near("prone capsule base matches standing",
                   FeetOf(Spawn(t), t, PlayerStance.Prone), standing, 1e-4f);

            /* And it has to hold at every height in between, not just the three
             * named stances, because a transition interpolates through them and a
             * base that dipped mid-transition would sink a player who was merely
             * passing through that height. */
            float worst = 0f;
            float worstHeight = 0f;
            for (float h = t.ProneHeight; h <= t.StandingHeight; h += 0.01f)
            {
                MovementVolume v = t.VolumeForHeight(h);
                float bottom = Spawn(t).Position.y + v.CentreOffsetY
                             - Mathf.Max(v.Height * 0.5f, v.Radius);
                float error = Mathf.Abs(bottom - standing);
                if (error > worst) { worst = error; worstHeight = h; }
            }
            r.Near($"capsule base is stable at every height (worst at {worstHeight:0.00}m)",
                   worst, 0f, 1e-4f);

            /* The cause, stated as its own check: a capsule wider than it is tall
             * is a sphere, and the height field stops meaning anything. */
            for (float h = t.ProneHeight; h <= t.StandingHeight; h += 0.05f)
            {
                if (t.RadiusFor(h) * 2f > h + 1e-4f)
                {
                    r.True($"radius never exceeds half the height (failed at {h:0.00}m)", false);
                    return;
                }
            }
            r.True("radius never exceeds half the height", true);

            CheckGrowthRegion(r, t);
        }

        /// <summary>
        /// The volume <see cref="MovementVolume.GrowthRegion"/> asks the world about
        /// must never reach below the player's own feet.
        ///
        /// THIS IS THE CHECK THAT WOULD HAVE CAUGHT THE PRONE TRAP, and it is worth
        /// being clear about why nothing else did. Standing up is refused when
        /// anything overlaps that volume; the player is standing ON the ground; so a
        /// probe that dips below the capsule's base finds the ground, every tick,
        /// everywhere on the map. Prone is where it bit — the probe hung 5cm under
        /// the floor — and the symptom was not "standing up is unreliable" but
        /// "prone has no exit at all", since the probe for crouching is built the
        /// same way.
        ///
        /// It is asserted here, on the geometry itself, rather than by playing a
        /// player through a stub world. Every stance test in this file ran on flat
        /// ground and passed while the real collider was refusing every stand-up,
        /// because the stub answered Fits its own way and had no probe volume to get
        /// wrong. A check that goes through a world can only ever be as right as the
        /// world.
        ///
        /// Every ordered pair of heights is tried, not just the three named stances,
        /// because a transition re-checks its own growth once per tick against an
        /// interpolated height — so the intermediate pairs are the ones that actually
        /// run, and they are where the degenerate radii live.
        /// </summary>
        private static void CheckGrowthRegion(Report r, MovementTuning t)
        {
            Vector3 origin = Spawn(t).Position;
            float feet = FeetOf(Spawn(t), t, PlayerStance.Standing);

            float worstDip = 0f;
            float worstFrom = 0f, worstTo = 0f;
            bool spilled = false;

            for (float from = t.ProneHeight; from <= t.StandingHeight + 1e-4f; from += 0.05f)
            {
                for (float to = from; to <= t.StandingHeight + 1e-4f; to += 0.05f)
                {
                    MovementVolume current = t.VolumeForHeight(from);
                    MovementVolume target = t.VolumeForHeight(to);

                    if (!MovementVolume.GrowthRegion(origin, current, target,
                                                     out Vector3 lower, out Vector3 upper, out float radius))
                    {
                        continue;
                    }

                    float dip = feet - (lower.y - radius);
                    if (dip > worstDip) { worstDip = dip; worstFrom = from; worstTo = to; }

                    /* The other end matters too, though less dramatically: a probe
                     * reaching above the target's crown refuses a stand-up for
                     * something the player would never have touched. */
                    if (upper.y + radius > target.TopY(origin.y) + 1e-4f)
                        spilled = true;
                }
            }

            r.Near($"growth probe never reaches below the feet " +
                   $"(worst {worstFrom:0.00}m to {worstTo:0.00}m)", worstDip, 0f, 1e-4f);

            r.True("growth probe never reaches above the target's crown", !spilled);

            /* Spelled out as its own check because it is the case that shipped, and a
             * regression here is silent: the game plays, prone simply becomes a
             * stance you cannot leave. */
            MovementVolume prone = t.VolumeFor(PlayerStance.Prone);
            foreach (PlayerStance up in new[] { PlayerStance.Crouching, PlayerStance.Standing })
            {
                MovementVolume tall = t.VolumeFor(up);
                MovementVolume.GrowthRegion(origin, prone, tall, out Vector3 lo, out _, out float rad);

                r.True($"prone-to-{up} probe clears the floor",
                       lo.y - rad >= feet - 1e-4f);
            }
        }

        private static void CheckStances(Report r, MovementTuning t, float dt)
        {
            // Crouching from standing, in the open, must complete.
            PlayerMoveState s = Spawn(t);
            s = Run(s, t, dt, Input(0f, 0f, stance: StanceRequest.Crouching), 120);
            r.True("crouch request is granted", s.Stance == PlayerStance.Crouching);
            r.Near("crouch reaches CrouchingHeight", s.StanceHeight, t.CrouchingHeight, 1e-3f);

            /* THE IMPORTANT ONE. The capsule's base must not move when it
             * shrinks. Computed the same way the collider does, so this is
             * checking the volume arithmetic rather than restating it. */
            float feetStanding = FeetOf(Spawn(t), t, PlayerStance.Standing);
            float feetCrouched = FeetOf(s, t, PlayerStance.Crouching);
            r.Near("feet stay put when crouching", feetCrouched, feetStanding, 1e-3f);

            // Prone, then back up, both in the open.
            PlayerMoveState p = Spawn(t);
            p = Run(p, t, dt, Input(0f, 0f, stance: StanceRequest.Prone), 180);
            r.True("prone request is granted", p.Stance == PlayerStance.Prone);
            r.Near("prone reaches ProneHeight", p.StanceHeight, t.ProneHeight, 1e-3f);

            p = Run(p, t, dt, Input(0f, 0f, stance: StanceRequest.Standing), 180);
            r.True("standing up from prone works in the open", p.Stance == PlayerStance.Standing);
            r.Near("standing returns to StandingHeight", p.StanceHeight, t.StandingHeight, 1e-3f);

            /* The measured traverse time. Standing to prone should take
             * StanceTraverseSeconds, which is the one transition duration the
             * animation gives us (1.000s). Counted in ticks so the check is on
             * the derived rate rather than on a number restated. */
            int ticks = TicksToSettle(Spawn(t), t, dt,
                                     Input(0f, 0f, stance: StanceRequest.Prone),
                                     st => Mathf.Abs(st.StanceHeight - t.ProneHeight) < 1e-3f,
                                     600);
            float seconds = ticks * dt;
            r.Near("standing to prone takes StanceTraverseSeconds", seconds,
                   t.StanceTraverseSeconds, 2f * dt);

            /* Standing up under a ceiling must be REFUSED rather than resolved
             * through. The ceiling is placed just above a crouched player, so the
             * crouch fits and standing does not. */
            float crouchTop = FeetOf(s, t, PlayerStance.Crouching) + t.CrouchingHeight;
            var world = new StubWorld { CeilingY = crouchTop + 0.1f };

            PlayerMoveState under = s;
            for (int i = 0; i < 180; i++)
                under = PlayerMovement.Move(under, Input(0f, 0f, stance: StanceRequest.Standing),
                                            t, world, dt);

            r.True("standing up under a low ceiling is refused",
                   under.Stance != PlayerStance.Standing);
            r.True("blocked stand-up does not grow past the ceiling",
                   under.StanceHeight <= t.CrouchingHeight + 1e-3f);

            /* GOING PRONE ON A FLOOR MUST NOT SINK, which is the symptom this
             * suite failed to predict: in the map the player went prone and fell
             * through the world.
             *
             * Held for three seconds, which is long enough for the compounding
             * form of the fault to become unmistakable — a capsule that starts
             * embedded loses its ground contact, takes a tick of gravity, is
             * embedded further, and descends smoothly rather than failing once.
             *
             * Both the height AND grounded are checked. Position alone would pass
             * on a player hovering by luck, and grounded alone would pass on one
             * who had sunk to the backstop and landed on it. */
            PlayerMoveState toProne = Run(Spawn(t), t, dt,
                                          Input(0f, 0f, stance: StanceRequest.Prone), 180);
            r.True("prone on a floor stays grounded", toProne.Grounded);
            r.Near("prone on a floor does not sink", toProne.Position.y,
                   Spawn(t).Position.y, 0.02f);

            // The same while crawling, since movement re-queries every tick.
            PlayerMoveState crawling = Run(toProne, t, dt,
                                           Input(0f, 1f, stance: StanceRequest.Prone), 180);
            r.True("crawling stays grounded", crawling.Grounded);
            r.Near("crawling does not sink", crawling.Position.y, Spawn(t).Position.y, 0.02f);

            // And crouching, for the same reason.
            PlayerMoveState toCrouch = Run(Spawn(t), t, dt,
                                           Input(0f, 1f, stance: StanceRequest.Crouching), 180);
            r.True("crouch-walking stays grounded", toCrouch.Grounded);
            r.Near("crouch-walking does not sink", toCrouch.Position.y,
                   Spawn(t).Position.y, 0.02f);

            // And the player must still be able to get smaller, always.
            PlayerMoveState escape = under;
            for (int i = 0; i < 240; i++)
                escape = PlayerMovement.Move(escape, Input(0f, 0f, stance: StanceRequest.Prone),
                                             t, world, dt);
            r.True("going prone is never blocked", escape.Stance == PlayerStance.Prone);
        }

        private static void CheckJump(Report r, MovementTuning t, float dt)
        {
            PlayerMoveState s = Spawn(t);
            PlayerMoveState jumped = PlayerMovement.Move(s, Input(0f, 0f, jump: true), t, Flat, dt);

            r.Near("jump imparts JumpSpeed", jumped.Velocity.y, t.JumpSpeed, 1e-4f);
            r.True("jump leaves the ground", !jumped.Grounded);
            r.Near("jump costs stamina", jumped.Stamina,
                   t.StaminaMax - t.JumpStaminaCost, 0.5f);

            // Gravity must accumulate once airborne.
            PlayerMoveState falling = PlayerMovement.Move(jumped, Input(0f, 0f), t, Flat, dt);
            r.True("gravity decelerates a rising jump", falling.Velocity.y < jumped.Velocity.y);

            // A jump must come back down and re-ground on flat floor.
            PlayerMoveState landed = Run(jumped, t, dt, Input(0f, 0f), 240);
            r.True("a jump lands and re-grounds", landed.Grounded);
            r.Near("landing returns to the spawn height", landed.Position.y, s.Position.y, 0.02f);

            CheckJumpArc(r, t, dt);

            /* Jump while crouched must not jump — there is no crouch-jump clip —
             * and must instead be spent standing up, which is what this kind of
             * game universally does. */
            PlayerMoveState crouched = Run(Spawn(t), t, dt,
                                           Input(0f, 0f, stance: StanceRequest.Crouching), 120);
            PlayerMoveState fromCrouch = PlayerMovement.Move(
                crouched, Input(0f, 0f, jump: true, stance: StanceRequest.Crouching), t, Flat, dt);

            r.Near("crouched jump does not leave the ground", fromCrouch.Velocity.y, 0f, 1e-4f);
            r.True("crouched jump asks to stand up instead",
                   fromCrouch.Stance == PlayerStance.Standing);

            // Not enough stamina, no jump.
            PlayerMoveState tired = Spawn(t);
            tired.Stamina = t.JumpStaminaCost * 0.5f;
            PlayerMoveState refused = PlayerMovement.Move(tired, Input(0f, 0f, jump: true), t, Flat, dt);
            r.Near("jump refused without stamina", refused.Velocity.y, 0f, 1e-4f);
            r.True("refused jump stays grounded", refused.Grounded);
        }

        /// <summary>
        /// The jump must fly its whole arc and land on the floor rather than being
        /// caught in mid-air on the way down.
        ///
        /// ---------------------------------------------------------------------
        /// WHAT WAS WRONG, AND WHY THE EXISTING CHECKS ALL PASSED
        ///
        /// The ground probe reached <c>GroundProbeDistance</c> — 0.35m — on every
        /// tick, airborne or not. That distance exists to keep a WALKING player
        /// attached to a downhill slope, where each tick's horizontal step leaves the
        /// capsule slightly off the surface. Applied to a descending jump it did
        /// something else entirely: as soon as the floor came within 0.35m the
        /// capsule was teleported down onto it and re-grounded.
        ///
        /// 0.35m is more than half the 0.63m apex this jump reaches, so the last
        /// third of every jump did not happen. It landed early, instantly, and from a
        /// standing start instead of at the end of an arc.
        ///
        /// Every jump check above still passed, and that is the interesting part.
        /// "A jump lands and re-grounds" — it did, sooner. "Landing returns to the
        /// spawn height" — it did, having been snapped there. Both assert the
        /// ENDPOINTS, and the endpoints were right; it was the path between them
        /// that was cut. So these check the shape of the arc instead: how long it
        /// lasts, and whether the player is ever declared grounded while visibly in
        /// the air.
        /// </summary>
        private static void CheckJumpArc(Report r, MovementTuning t, float dt)
        {
            PlayerMoveState s = Spawn(t);
            float floor = FeetOf(s, t, PlayerStance.Standing);

            PlayerMoveState state = PlayerMovement.Move(s, Input(0f, 0f, jump: true), t, Flat, dt);

            int airTicks = 1;
            float apex = 0f;
            float worstTeleport = 0f;

            for (int i = 0; i < 600 && !state.Grounded; i++)
            {
                float wasY = state.Position.y;
                float wasVy = state.Velocity.y;

                state = PlayerMovement.Move(state, Input(0f, 0f), t, Flat, dt);
                airTicks++;

                apex = Mathf.Max(apex, FeetOf(state, t, PlayerStance.Standing) - floor);

                /* HOW FAR THE CAPSULE FELL AGAINST HOW FAR ITS VELOCITY ALLOWS.
                 *
                 * This is the check that actually catches the snap, and getting it
                 * wrong the obvious way is instructive: measuring how high the player
                 * was on the tick they became grounded reports the height AFTER the
                 * probe has already pulled them down, so it reads one skin width
                 * whether the probe reached 0.02m or 0.35m. It cannot fail.
                 *
                 * A teleport is visible in the DELTA instead. Gravity and the sweep
                 * can only move the capsule by its own velocity over one tick, so
                 * anything beyond that came from the ground probe settling — which is
                 * exactly what should not be happening in mid-air. */
                float drop = wasY - state.Position.y;
                float allowed = Mathf.Abs(wasVy) * dt + 2f * t.SkinWidth;
                worstTeleport = Mathf.Max(worstTeleport, drop - allowed);
            }

            /* Ballistic airtime for this tuning: v = at, up and down. Compared
             * against the derived value rather than a literal so retuning the jump
             * does not turn this into a false failure. */
            float expected = 2f * t.JumpSpeed / -t.Gravity;
            float actual = airTicks * dt;

            /* Two ticks of tolerance, not four. The snap this guards against cost
             * about five, so a loose bound here would pass the very fault the check
             * exists for — and the arithmetic is exact enough to afford a tight one. */
            r.Near("a jump stays airborne for its whole ballistic arc", actual, expected, 2f * dt);

            /* The apex, for the same reason: a snap on the way down does not move the
             * apex, so this separates "the jump was cut short" from "the jump was
             * never high enough". */
            float expectedApex = t.JumpSpeed * t.JumpSpeed / (2f * -t.Gravity);
            r.Near("a jump reaches its ballistic apex", apex, expectedApex, 0.05f);

            r.Near($"an airborne capsule is never teleported downward", worstTeleport, 0f, 1e-4f);

            /* And the stick distance must still do its own job, which is the thing
             * most easily broken by shortening a ground probe. A player who is
             * already grounded has to stay grounded over a drop smaller than
             * StepHeight, or they bounce down every hill.
             *
             * Modelled as a floor that sits half a step below the player's feet,
             * which is where a walking player finds themselves for one tick on any
             * downhill slope. Spawn puts the feet at zero, so the drop is the floor's
             * own depth. */
            var ledge = new StubWorld { FloorY = -t.StepHeight * 0.5f };
            PlayerMoveState walking = PlayerMovement.Move(Spawn(t), Input(0f, 1f), t, ledge, dt);

            r.True("a grounded player sticks to a small step down", walking.Grounded);
        }

        private static void CheckStamina(Report r, MovementTuning t, float dt)
        {
            // Sprinting drains at the stated rate.
            PlayerMoveState s = Spawn(t);
            s = Run(s, t, dt, Input(0f, 1f, sprint: true), 60);
            float expected = t.StaminaMax - t.SprintDrainPerSecond;
            r.Near("sprinting drains stamina at the stated rate", s.Stamina, expected, 0.5f);

            // The regen delay must actually hold recovery off.
            PlayerMoveState held = Run(s, t, dt, Input(0f, 0f), 1);
            r.True("regen does not start immediately after sprinting",
                   held.Stamina <= s.Stamina + 1e-4f);

            // And recovery must happen once the delay has passed.
            PlayerMoveState rested = Run(s, t, dt, Input(0f, 0f), 240);
            r.True("stamina recovers after the delay", rested.Stamina > s.Stamina);

            /* Exhaustion, and the hysteresis that stops sprint stuttering.
             *
             * The regen delay is seeded so the bar cannot climb back over the
             * recovery threshold while the speed is being measured: 45 ticks is
             * 0.75s against a 1.0s delay. Without that, this check measures the
             * refusal and the recovery at the same time and fails for a correct
             * reason — crossing 25% legitimately re-enables sprint, so holding
             * sprint for a second and a half from empty ends up sprinting again.
             * That is the behaviour wanted; it just is not what this line is
             * asking about. */
            PlayerMoveState spent = Spawn(t);
            spent.Stamina = 0f;
            spent.Exhausted = true;
            spent.RegenDelay = t.StaminaRegenDelay;

            PlayerMoveState whileSpent = Run(spent, t, dt, Input(0f, 1f, sprint: true), 45);
            r.True("exhausted player stays exhausted inside the regen delay",
                   whileSpent.Exhausted);
            r.Near("exhausted player moves at run speed, not sprint",
                   Planar(whileSpent), t.RunSpeed * t.SpeedScale, 0.05f);

            // Long enough to clear the recovery fraction.
            PlayerMoveState recovered = Run(spent, t, dt, Input(0f, 0f), 600);
            r.True("exhaustion clears once enough stamina is back", !recovered.Exhausted);

            /* And sprint has to actually come back afterwards. Without this the
             * suite would pass just as happily if exhaustion were terminal. */
            r.Near("sprint returns after recovery",
                   Planar(Run(recovered, t, dt, Input(0f, 1f, sprint: true), 60)),
                   t.SprintSpeed * t.SpeedScale, 0.05f);

            // Stamina must never leave its range, whatever the input.
            PlayerMoveState clamped = Run(Spawn(t), t, dt, Input(0f, 1f, sprint: true), 3000);
            r.True("stamina never goes negative", clamped.Stamina >= 0f);
            PlayerMoveState full = Run(Spawn(t), t, dt, Input(0f, 0f), 3000);
            r.True("stamina never exceeds max", full.Stamina <= t.StaminaMax + 1e-4f);
        }

        private static void CheckDeterminism(Report r, MovementTuning t, float dt)
        {
            /* The property reconciliation is built on, checked the only way it can
             * be checked cheaply: run a varied input sequence twice from the same
             * start and demand bit-identical output.
             *
             * Varied on purpose — a sequence that only walks forward would pass
             * even if the stance machine were nondeterministic. This one crouches,
             * goes prone, stands, jumps, sprints and turns. */
            PlayerMoveState a = Spawn(t);
            PlayerMoveState b = Spawn(t);

            for (int i = 0; i < 600; i++)
            {
                PlayerTickInput input = Varied(i);
                a = PlayerMovement.Move(a, input, t, Flat, dt);
                b = PlayerMovement.Move(b, input, t, Flat, dt);
            }

            r.True("replay is bit-identical: position", Exact(a.Position, b.Position));
            r.True("replay is bit-identical: velocity", Exact(a.Velocity, b.Velocity));
            r.True("replay is bit-identical: stance", a.Stance == b.Stance);
            r.True("replay is bit-identical: stance height",
                   a.StanceHeight.Equals(b.StanceHeight));
            r.True("replay is bit-identical: stamina", a.Stamina.Equals(b.Stamina));
            r.True("replay is bit-identical: grounded", a.Grounded == b.Grounded);
            r.True("replay is bit-identical: exhausted", a.Exhausted == b.Exhausted);

            /* Nothing may become NaN, ever. A NaN position is unrecoverable
             * rather than merely wrong: every later comparison against it is
             * false, so even the fall backstop stops firing. */
            r.True("no NaN in position", IsFinite(a.Position));
            r.True("no NaN in velocity", IsFinite(a.Velocity));
            r.True("no NaN in stance height", !float.IsNaN(a.StanceHeight));
            r.True("no NaN in stamina", !float.IsNaN(a.Stamina));
        }

        private static void CheckTuningSanitize(Report r)
        {
            /* The absent-versus-zero trap, from the direction that actually
             * happens: every preset already on disk predates every stance, gait
             * and stamina field, so JsonUtility fills all of them with zero. A
             * default-constructed struct is exactly that case. */
            MovementTuning zeroed = default;
            MovementTuning fixedUp = zeroed.Sanitize();
            MovementTuning d = MovementTuning.Default;

            r.Near("Sanitize restores SpeedScale from an old preset", fixedUp.SpeedScale, d.SpeedScale, 1e-6f);
            r.Near("Sanitize restores RunSpeed", fixedUp.RunSpeed, d.RunSpeed, 1e-6f);
            r.Near("Sanitize restores StandingHeight", fixedUp.StandingHeight, d.StandingHeight, 1e-6f);
            r.Near("Sanitize restores ProneHeight", fixedUp.ProneHeight, d.ProneHeight, 1e-6f);
            r.Near("Sanitize restores StaminaMax", fixedUp.StaminaMax, d.StaminaMax, 1e-6f);
            r.Near("Sanitize restores MaxSlopeAngle", fixedUp.MaxSlopeAngle, d.MaxSlopeAngle, 1e-6f);
            r.Near("Sanitize restores CapsuleRadius", fixedUp.CapsuleRadius, d.CapsuleRadius, 1e-6f);
            r.Near("Sanitize restores StanceTraverseSeconds",
                   fixedUp.StanceTraverseSeconds, d.StanceTraverseSeconds, 1e-6f);

            // NaN must not survive, on any field, or it reaches Position in a tick.
            MovementTuning poisoned = MovementTuning.Default;
            poisoned.RunSpeed = float.NaN;
            poisoned.Gravity = float.NaN;
            poisoned.StandingHeight = float.NaN;
            MovementTuning cleaned = poisoned.Sanitize();
            r.True("Sanitize removes NaN", !float.IsNaN(cleaned.RunSpeed) &&
                                          !float.IsNaN(cleaned.Gravity) &&
                                          !float.IsNaN(cleaned.StandingHeight));

            // Heights must not cross, or Fits refuses to let a crouched player up.
            MovementTuning crossed = MovementTuning.Default;
            crossed.CrouchingHeight = 5f;
            crossed.ProneHeight = 4f;
            MovementTuning ordered = crossed.Sanitize();
            r.True("Sanitize keeps stance heights ordered",
                   ordered.ProneHeight <= ordered.CrouchingHeight &&
                   ordered.CrouchingHeight <= ordered.StandingHeight);
        }

        // ------------------------------------------------------------------
        // Harness
        // ------------------------------------------------------------------

        private static readonly StubWorld Flat = new StubWorld();

        /// <summary>
        /// An analytic world: a floor at y = 0 and optionally a ceiling.
        ///
        /// Analytic rather than built out of real colliders because these checks
        /// are about the movement rules, and a real scene would make them depend
        /// on Unity's capsule cast, on the physics step having run, and on a scene
        /// existing at all. Being able to substitute this is the reason
        /// <see cref="IMovementCollider"/> is an interface.
        /// </summary>
        private sealed class StubWorld : IMovementCollider
        {
            public float FloorY = 0f;

            /// <summary>NaN for no ceiling, which is the common case.</summary>
            public float CeilingY = float.NaN;

            public bool Sweep(Vector3 position, Vector3 direction, float distance,
                              in MovementVolume volume, out MovementHit hit)
            {
                hit = default;

                Bounds(position, volume, out float bottom, out float top);

                if (direction.y < -0.5f)
                {
                    float gap = bottom - FloorY;
                    if (gap <= distance)
                    {
                        hit = new MovementHit { Normal = Vector3.up, Distance = Mathf.Max(0f, gap) };
                        return true;
                    }
                    return false;
                }

                if (direction.y > 0.5f && !float.IsNaN(CeilingY))
                {
                    float gap = CeilingY - top;
                    if (gap <= distance)
                    {
                        hit = new MovementHit { Normal = Vector3.down, Distance = Mathf.Max(0f, gap) };
                        return true;
                    }
                }

                // No walls: horizontal motion is never blocked in this world.
                return false;
            }

            public Vector3 ResolveOverlap(Vector3 position, in MovementVolume volume)
            {
                Bounds(position, volume, out float bottom, out _);

                if (bottom < FloorY)
                    position.y += FloorY - bottom;

                return position;
            }

            /// <summary>
            /// Whether the growing capsule has room, tested against this world's
            /// floor and ceiling.
            ///
            /// THE REGION COMES FROM <see cref="MovementVolume.GrowthRegion"/> —
            /// the same function the real collider uses — and that is the point of
            /// this method rather than a detail of it.
            ///
            /// It used to work the region out for itself, as a ceiling comparison
            /// against the target's top. That made it a SECOND IMPLEMENTATION OF THE
            /// GEOMETRY, and the two disagreed: the real collider built a probe
            /// capsule that hung below the floor in the prone stance and refused
            /// every stand-up on the map, while this stub had no probe capsule to get
            /// wrong and cheerfully reported "standing up from prone works in the
            /// open". The suite passed. Prone was a trap.
            ///
            /// docs/movement-model.md already records this lesson once, from the
            /// prone fall-through: a hand-written world is a second implementation,
            /// and a test only checks what its stub does not also get wrong. Sharing
            /// the function is the version of that lesson that cannot be forgotten.
            ///
            /// THE FLOOR TEST IS WHAT CATCHES IT. A probe that reaches below the
            /// ground is the fault, so this world has to be able to see the ground —
            /// which the old ceiling-only version could not, whatever region it had
            /// been handed.
            /// </summary>
            public bool Fits(Vector3 position, in MovementVolume current, in MovementVolume target)
            {
                if (!MovementVolume.GrowthRegion(position, current, target,
                                                 out Vector3 lower, out Vector3 upper, out float radius))
                {
                    return true;
                }

                if (lower.y - radius < FloorY)
                    return false;

                return float.IsNaN(CeilingY) || upper.y + radius <= CeilingY;
            }

            /// <summary>
            /// The capsule's true vertical extent, which is NOT its height.
            ///
            /// <c>max(height/2, radius)</c>, because below twice the radius a Unity
            /// capsule stops being a capsule and is a sphere of that radius with the
            /// height ignored. Getting this wrong here is what let the prone
            /// fall-through ship: this stub used <c>height/2</c>, so it modelled a
            /// prone capsule 10cm shorter than the one the real collider builds, and
            /// the whole suite agreed with the bug rather than catching it.
            ///
            /// The lesson is worth more than the fix. A hand-written world is a
            /// SECOND implementation of the geometry, and a test only checks what its
            /// stub does not also get wrong — so the stub has to model the real
            /// shape, not the shape the code being tested assumes.
            ///
            /// It now delegates to <see cref="MovementVolume"/> rather than restating
            /// the max, which is the same lesson applied a second time: the reason
            /// this comment exists is that a copy of that expression was once wrong
            /// here while being right there.
            /// </summary>
            private static void Bounds(Vector3 position, in MovementVolume volume,
                                       out float bottom, out float top)
            {
                bottom = volume.BaseY(position.y);
                top = volume.TopY(position.y);
            }
        }

        /// <summary>A standing player with full stamina, feet on the floor at y = 0.</summary>
        private static PlayerMoveState Spawn(MovementTuning t)
        {
            return new PlayerMoveState
            {
                // The origin is the standing capsule's centre, so feet at zero
                // puts it half a standing height up. See MovementVolume.
                Position = new Vector3(0f, t.StandingHeight * 0.5f, 0f),
                Velocity = Vector3.zero,
                Yaw = 0f,
                Pitch = 0f,
                Grounded = true,
                Stance = PlayerStance.Standing,
                StanceHeight = t.StandingHeight,
                Stamina = t.StaminaMax,
                Exhausted = false,
                RegenDelay = 0f,
            };
        }

        private static PlayerTickInput Input(float x, float z,
                                            bool sprint = false,
                                            bool walk = false,
                                            bool jump = false,
                                            StanceRequest stance = StanceRequest.Standing)
        {
            return new PlayerTickInput
            {
                MoveX = x,
                MoveZ = z,
                Yaw = 0f,
                Pitch = 0f,
                Sprint = sprint,
                Walk = walk,
                Jump = jump,
                DesiredStance = stance,
            };
        }

        /// <summary>An input sequence that exercises every branch, keyed on tick.</summary>
        private static PlayerTickInput Varied(int i)
        {
            StanceRequest stance =
                (i / 90) % 3 == 1 ? StanceRequest.Crouching :
                (i / 90) % 3 == 2 ? StanceRequest.Prone : StanceRequest.Standing;

            return new PlayerTickInput
            {
                MoveX = Mathf.Sin(i * 0.11f),
                MoveZ = Mathf.Cos(i * 0.07f),
                Yaw = i * 1.7f,
                Pitch = Mathf.Sin(i * 0.03f) * 40f,
                Sprint = (i % 7) < 4,
                Walk = (i % 23) == 0,
                Jump = (i % 47) == 0,
                DesiredStance = stance,
            };
        }

        private static PlayerMoveState Run(PlayerMoveState s, MovementTuning t, float dt,
                                           PlayerTickInput input, int ticks)
        {
            for (int i = 0; i < ticks; i++)
                s = PlayerMovement.Move(s, input, t, Flat, dt);
            return s;
        }

        /// <summary>Planar speed after holding one input long enough to settle.</summary>
        private static float Settle(MovementTuning t, float dt, PlayerTickInput input, int ticks = 120)
        {
            return Planar(Run(Spawn(t), t, dt, input, ticks));
        }

        private static int TicksToSettle(PlayerMoveState s, MovementTuning t, float dt,
                                         PlayerTickInput input,
                                         Func<PlayerMoveState, bool> done, int cap)
        {
            for (int i = 1; i <= cap; i++)
            {
                s = PlayerMovement.Move(s, input, t, Flat, dt);
                if (done(s))
                    return i;
            }
            return cap;
        }

        private static float Planar(PlayerMoveState s)
        {
            Vector3 v = s.Velocity;
            v.y = 0f;
            return v.magnitude;
        }

        /// <summary>
        /// The floor the capsule's base actually sits on, for the feet-stay-put
        /// check.
        ///
        /// Uses the TRUE extent, <c>max(height/2, radius)</c>, and not half the
        /// height. That distinction is the whole prone fall-through: this helper
        /// used to divide the height, so it reported the feet where the movement
        /// code believed them to be rather than where the capsule really was, and
        /// agreed with the bug.
        /// </summary>
        private static float FeetOf(PlayerMoveState s, MovementTuning t, PlayerStance stance)
        {
            MovementVolume v = t.VolumeFor(stance);
            return s.Position.y + v.CentreOffsetY - Mathf.Max(v.Height * 0.5f, v.Radius);
        }

        /// <summary>
        /// Mirror of PlayerMovement's own direction scaling, for the two sprint-arc
        /// checks where the expected speed depends on it.
        ///
        /// A restatement, which is normally the wrong shape for a test. It is
        /// acceptable here only because these two checks are about the ARC — which
        /// gait was granted — and the scaling is incidental to that; the scalars
        /// themselves are checked directly against the tuning in CheckSpeeds.
        /// </summary>
        private static float DirectionScaleOf(PlayerTickInput input, MovementTuning t)
        {
            Vector3 wish = new Vector3(input.MoveX, 0f, input.MoveZ);
            if (wish.sqrMagnitude > 1f) wish.Normalize();

            float len = wish.magnitude;
            if (len < 1e-3f) return 1f;

            Vector3 u = wish / len;
            float along = u.z >= 0f ? 1f : t.BackScale;
            return Mathf.Lerp(along, t.StrafeScale, Mathf.Abs(u.x));
        }

        private static bool Exact(Vector3 a, Vector3 b) =>
            a.x.Equals(b.x) && a.y.Equals(b.y) && a.z.Equals(b.z);

        private static bool IsFinite(Vector3 v) =>
            !float.IsNaN(v.x) && !float.IsNaN(v.y) && !float.IsNaN(v.z) &&
            !float.IsInfinity(v.x) && !float.IsInfinity(v.y) && !float.IsInfinity(v.z);

        // ------------------------------------------------------------------
        // Reporting
        // ------------------------------------------------------------------

        public sealed class Check
        {
            public string Name;
            public bool Pass;
            public string Detail;
        }

        public sealed class Report
        {
            public readonly List<Check> Checks = new List<Check>();

            public int Total => Checks.Count;
            public int Passed { get { int n = 0; foreach (Check c in Checks) if (c.Pass) n++; return n; } }
            public int Failed => Total - Passed;

            public void True(string name, bool condition)
            {
                Checks.Add(new Check { Name = name, Pass = condition, Detail = condition ? "" : "false" });
            }

            public void Near(string name, float actual, float expected, float tolerance)
            {
                bool pass = Mathf.Abs(actual - expected) <= tolerance;
                Checks.Add(new Check
                {
                    Name = name,
                    Pass = pass,
                    Detail = pass ? "" : Fmt(actual) + " vs expected " + Fmt(expected) +
                                         " (tolerance " + Fmt(tolerance) + ")",
                });
            }

            public string FailureSummary()
            {
                var sb = new StringBuilder();
                foreach (Check c in Checks)
                {
                    if (c.Pass) continue;
                    sb.Append("  FAIL  ").Append(c.Name);
                    if (!string.IsNullOrEmpty(c.Detail)) sb.Append("  —  ").Append(c.Detail);
                    sb.AppendLine();
                }
                return sb.ToString();
            }
        }

        private static string Fmt(float v) => v.ToString("R", CultureInfo.InvariantCulture);

        private static string Esc(string s) => s.Replace("\\", "\\\\").Replace("\"", "\\\"");

        /// <summary>
        /// Writes the result to reports/ as JSON.
        ///
        /// Hand-rolled rather than through JsonUtility because JsonUtility cannot
        /// serialize a List of a nested class without more ceremony than the
        /// output is worth, and this is the project's stated convention: metrics go
        /// to reports/*.json as machine-readable numbers, never console-only,
        /// because a number that only ever appeared in a log cannot be compared
        /// against the next run.
        /// </summary>
        private static void Write(Report report)
        {
            string root = Directory.GetParent(Application.dataPath).FullName;
            string path = Path.Combine(root, ReportPath.Replace('/', Path.DirectorySeparatorChar));
            Directory.CreateDirectory(Path.GetDirectoryName(path));

            var sb = new StringBuilder();
            sb.AppendLine("{");
            sb.AppendLine($"  \"generated\": \"{DateTime.UtcNow:yyyy-MM-ddTHH:mm:ssZ}\",");
            sb.AppendLine("  \"generator\": \"MovementSelfCheck\",");
            sb.AppendLine($"  \"total\": {report.Total},");
            sb.AppendLine($"  \"passed\": {report.Passed},");
            sb.AppendLine($"  \"failed\": {report.Failed},");
            sb.AppendLine("  \"checks\": [");

            for (int i = 0; i < report.Checks.Count; i++)
            {
                Check c = report.Checks[i];
                string comma = i == report.Checks.Count - 1 ? "" : ",";
                sb.AppendLine($"    {{ \"name\": \"{Esc(c.Name)}\", \"pass\": {(c.Pass ? "true" : "false")}, " +
                              $"\"detail\": \"{Esc(c.Detail ?? "")}\" }}{comma}");
            }

            sb.AppendLine("  ]");
            sb.AppendLine("}");

            File.WriteAllText(path, sb.ToString());
        }
    }
}

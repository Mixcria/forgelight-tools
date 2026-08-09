using UnityEngine;

namespace Noth1z1.Movement
{
    /// <summary>
    /// Pure movement math: Move(state, input, tuning, collider, dt) -> newState.
    ///
    /// Static and side-effect free on purpose. Given the same state, input,
    /// tuning and dt it returns the same result on every machine, every time —
    /// which is what lets the client predict a tick locally and the server
    /// replay that same tick and agree.
    ///
    /// Deliberately absent, per CLAUDE.md:
    ///   - Time.deltaTime / Time.time  -> dt is supplied by the tick
    ///   - UnityEngine.Random          -> unsynced by definition
    ///   - Physics raycasts / overlaps -> reached through IMovementCollider
    ///
    /// That third one used to be a flat prohibition and is now a redirection,
    /// which is a real loosening and worth being explicit about. Collision is
    /// genuinely a query against scene state, and scene state is genuinely a
    /// hidden input — right up until the physics step is moved onto the network
    /// tick, which is what flipping m_AutoSimulation and Fish-Net's
    /// PhysicsMode.TimeManager together achieve. With the step and the tick
    /// advancing in lockstep, a replay of tick N queries the world as of tick N,
    /// and the query stops being hidden. It arrives as an argument rather than
    /// being reached for, so this function is still a function of its inputs.
    /// The conditions that keep it true are listed on IMovementCollider.
    ///
    /// ---------------------------------------------------------------------
    /// THE MODEL, AND WHERE IT COMES FROM
    ///
    /// Two independent axes, which is how H1Z1's own animation container is
    /// organised: a STANCE (standing / crouching / prone) and, while standing, a
    /// GAIT (walk / run / sprint). Everything below follows from what that
    /// container does and does not contain, measured over its 1512 clips:
    ///
    ///   Three gaits, and the default is RUN. The shipped
    ///   InputProfile_Default.xml binds `Sprint` and `ToggleWalk` as separate
    ///   actions, so walking is a modifier off the default and sprinting is a
    ///   third state above it — not a two-speed system.
    ///
    ///   SPRINT IS FORWARD ONLY. There is a `SprintNorth` clip for every weapon
    ///   and no sprint clip for any other direction anywhere in the container. A
    ///   game with sideways sprinting animates it. See ResolveGait.
    ///
    ///   CROUCH AND PRONE HAVE ONE SPEED EACH. Crouch ships Walk, Strafe and
    ///   BackPedal and no run or sprint; prone ships Crawl in eight directions
    ///   and nothing else. So the gait keys do nothing outside standing.
    ///
    ///   STAMINA EXISTS. `Male_Empty_Additive_IdleStamina` and
    ///   `Male_Empty_IdleExhausted` are in the container; a game without
    ///   exhaustion does not animate being exhausted. The rates are invented —
    ///   see MovementTuning.
    ///
    /// The speeds themselves are measured off the feet of those same clips,
    /// because none of them carry root motion. Method and confidence per clip:
    /// docs/movement-model.md.
    ///
    /// ---------------------------------------------------------------------
    /// ORDER OF OPERATIONS, and why it is this order
    ///
    /// The stance resolves FIRST, before anything moves, because the stance
    /// decides the capsule and the capsule is what every sweep this tick is
    /// made with. Resolving it afterwards would sweep the old shape and then
    /// change it, so the tick a player crouched would be simulated standing.
    ///
    /// Gait, and therefore speed, resolves after the stance for the same reason
    /// in miniature: crouching caps the speed, so the cap has to be known before
    /// the target velocity is built.
    /// </summary>
    public static class PlayerMovement
    {
        /// <summary>
        /// How close the capsule height has to be to its destination before the
        /// stance change counts as finished, in metres.
        ///
        /// Needed because the height converges by a fixed step per tick and will
        /// generally overshoot or undershoot the exact target rather than land on
        /// it. Without a tolerance the player would be treated as permanently
        /// mid-transition, permanently at StanceChangeSpeedScale, and permanently
        /// unable to jump — a bug that would present as "crouch broke my jump"
        /// long after the crouch ended.
        /// </summary>
        private const float StanceSettled = 1e-4f;

        /// <summary>Below this, movement input counts as no input at all.</summary>
        private const float InputDeadzone = 1e-3f;

        /// <summary>
        /// How far an AIRBORNE capsule looks for ground, in skin widths. See the
        /// note on <see cref="ProbeGround"/> for why this is not
        /// <see cref="MovementTuning.GroundProbeDistance"/>.
        ///
        /// Two rather than one because the capsule is parked at exactly one skin
        /// width by the sweep that landed it, and a threshold sitting exactly on the
        /// value it is testing is decided by the last bit of a float. Two is clear of
        /// that and still an order of magnitude below the stick distance, so it can
        /// only ever find a surface the player has genuinely arrived at.
        ///
        /// Not a tuning field, deliberately. It is not a number anyone should want to
        /// tune — it says "touching", and the knob for how forgiving the ground feels
        /// is GroundProbeDistance, which still governs every grounded tick.
        /// </summary>
        private const float LandingReachSkins = 2f;

        public static PlayerMoveState Move(PlayerMoveState state,
                                           PlayerTickInput input,
                                           MovementTuning tuning,
                                           IMovementCollider collider,
                                           float dt)
        {
            // Look is authoritative from input, not integrated, so a replayed
            // tick always lands on the same facing.
            state.Yaw = input.Yaw;
            state.Pitch = input.Pitch;

            /* A first tick, or a state that predates stances, arrives with
             * StanceHeight at zero — which would otherwise be read as a capsule
             * of no height and collide with nothing. Seeded here rather than at
             * the spawn point because the reconcile can also deliver it, and
             * there is no constructor to put it in. */
            if (!(state.StanceHeight > 0f))
                state.StanceHeight = tuning.HeightFor(state.Stance);

            ResolveStance(ref state, input, tuning, collider, dt);

            MovementVolume volume = tuning.VolumeForHeight(state.StanceHeight);
            bool transitioning = Mathf.Abs(state.StanceHeight - tuning.HeightFor(state.Stance)) > StanceSettled;

            // Horizontal intent, in the player's own frame.
            Vector3 wish = new Vector3(input.MoveX, 0f, input.MoveZ);
            if (wish.sqrMagnitude > 1f)
            {
                wish.Normalize(); // no diagonal speed bonus
            }

            PlayerGait gait = ResolveGait(state, input, wish, tuning, transitioning);

            float speed = tuning.SpeedFor(state.Stance, gait)
                        * tuning.SpeedScale
                        * DirectionScale(wish, tuning);

            if (transitioning)
                speed *= tuning.StanceChangeSpeedScale;

            Vector3 target = RotateAroundY(wish, state.Yaw) * speed;

            /* Air control is a scale on acceleration, not a separate rate, so
             * that AirControl = 1 collapses to the grounded case exactly. The
             * alternative — an independent AirAccel — has two knobs that have to
             * be kept equal to express "same authority in the air", and they
             * drift the moment somebody tunes only one of them.
             *
             * Read from Grounded *before* the jump below flips it, so the tick
             * you leave the ground still steers with ground authority. */
            float accel = state.Grounded
                ? tuning.Acceleration
                : tuning.Acceleration * tuning.AirControl;

            /* Converging toward the target rather than assigning it. MoveTowards
             * is used rather than a lerp because it is frame-rate independent by
             * construction: it advances a fixed distance per tick, so the result
             * depends on dt linearly and a replayed tick with the same dt lands
             * identically. A lerp factor of accel*dt would not — it compounds,
             * and the same elapsed time split into different tick counts gives
             * different answers, which is precisely the class of bug
             * reconciliation exists to surface.
             *
             * Stopping needs no separate friction term: with no input the target
             * is the zero vector and the same rate carries velocity back down. */
            Vector3 planar = new Vector3(state.Velocity.x, 0f, state.Velocity.z);
            planar = Vector3.MoveTowards(planar, target, accel * dt);

            state.Velocity.x = planar.x;
            state.Velocity.z = planar.z;

            /* Jumping is standing-only, and that is measured rather than chosen:
             * the container has no crouch-jump or prone-jump clip. A jump request
             * from a lower stance is spent standing up instead, which ResolveStance
             * has already acted on this tick. */
            bool canJump = state.Grounded
                        && state.Stance == PlayerStance.Standing
                        && !transitioning
                        && state.Stamina >= tuning.JumpStaminaCost;

            if (canJump && input.Jump)
            {
                state.Velocity.y = tuning.JumpSpeed;
                state.Grounded = false;
                state.Stamina -= tuning.JumpStaminaCost;
                state.RegenDelay = tuning.StaminaRegenDelay;
            }
            else
            {
                state.Velocity.y += tuning.Gravity * dt;
            }

            // After the jump, so a jump's own stamina cost is not also refunded
            // by this tick's regeneration.
            UpdateStamina(ref state, gait, wish, tuning, dt);

            // Anything already intersecting geometry has to be pushed clear
            // before a sweep can mean anything — see IMovementCollider.
            state.Position = collider.ResolveOverlap(state.Position, volume);

            /* Grounded is read here, after the jump above may have cleared it, so
             * the tick a player jumps cannot also step up. Stepping is for walking
             * over things; a rising capsule that stepped would climb walls. */
            state.Position = SweepAndSlide(state.Position, state.Velocity * dt, collider, tuning,
                                           volume, state.Grounded, ref state.Velocity);

            ProbeGround(ref state, collider, tuning, volume);

            /* Backstop, not ground. Real ground is whatever the sweeps found;
             * this only catches a fall out of the world, where there is no
             * collider below at all and the position would otherwise run away.
             * See MovementTuning.GroundHeight. */
            if (state.Position.y <= tuning.GroundHeight)
            {
                state.Position.y = tuning.GroundHeight;
                state.Velocity.y = 0f;
                state.Grounded = true;
            }

            return state;
        }

        /// <summary>
        /// Rotates a horizontal vector by <paramref name="degrees"/> about Y.
        ///
        /// Written out rather than done with <c>Quaternion.Euler</c>, which is
        /// what this used to call, for a reason that turned out to matter more
        /// than tidiness: <c>Quaternion.Euler</c> is an ECall into Unity's native
        /// side, and it is the ONLY native call anywhere in Move. Removing it
        /// makes the whole movement function pure managed code, which means the
        /// assertions in MovementSelfCheck can be run outside the Editor
        /// entirely — no scene, no play mode, no Unity process. For a function
        /// whose correctness rests on being replayable, being able to replay it
        /// in a plain test harness is worth more than the call it replaces.
        ///
        /// The arithmetic is the standard left-handed yaw: positive degrees turn
        /// +Z toward +X, matching what <c>Quaternion.Euler(0, yaw, 0)</c> did, so
        /// this is a substitution rather than a change in behaviour. Only two
        /// components are computed because the input is horizontal by
        /// construction — the caller builds it from MoveX and MoveZ — and Y is
        /// carried through untouched rather than being assumed zero.
        /// </summary>
        private static Vector3 RotateAroundY(Vector3 v, float degrees)
        {
            float radians = degrees * Mathf.Deg2Rad;
            float sin = Mathf.Sin(radians);
            float cos = Mathf.Cos(radians);

            return new Vector3(v.x * cos + v.z * sin,
                               v.y,
                               -v.x * sin + v.z * cos);
        }

        // ------------------------------------------------------------------
        // Stance
        // ------------------------------------------------------------------

        /// <summary>
        /// Accepts or refuses the requested stance, then advances the capsule
        /// height toward whichever stance is now current.
        ///
        /// Two things are separated here that are easy to conflate: the stance is
        /// a DESTINATION and the height is where the capsule has actually got to.
        /// Keeping them apart is what makes a transition interruptible — release
        /// crouch halfway down and the destination changes while the height simply
        /// carries on from where it was, with no progress counter to invalidate.
        ///
        /// GROWING IS CONDITIONAL, SHRINKING IS NOT. Standing up needs somewhere
        /// to stand up into, so a taller stance is only accepted when the taller
        /// capsule actually fits. Getting smaller can never be blocked by
        /// geometry, so it is unconditional — which also means a player can always
        /// escape downward, and cannot be locked into a stance by the world.
        /// </summary>
        private static void ResolveStance(ref PlayerMoveState state,
                                          PlayerTickInput input,
                                          MovementTuning tuning,
                                          IMovementCollider collider,
                                          float dt)
        {
            PlayerStance requested = (PlayerStance)input.DesiredStance;

            /* Jump while crouched or prone means "get up", which is how this kind
             * of game universally behaves and costs nothing to honour: the jump
             * itself is refused above for lack of a standing stance, and this
             * turns that refusal into the thing the player actually wanted. */
            if (input.Jump && requested != PlayerStance.Standing)
                requested = PlayerStance.Standing;

            if (requested != state.Stance)
            {
                float requestedHeight = tuning.HeightFor(requested);

                bool growing = requestedHeight > state.StanceHeight;
                if (!growing || collider.Fits(state.Position,
                                              tuning.VolumeForHeight(state.StanceHeight),
                                              tuning.VolumeForHeight(requestedHeight)))
                {
                    state.Stance = requested;
                }
            }

            float targetHeight = tuning.HeightFor(state.Stance);

            /* One rate for every stance change, derived so that the full
             * standing-to-prone traverse takes StanceTraverseSeconds. That is the
             * one transition time the animation actually gives us —
             * `Male_Prone_Empty_Passive_To_StandIdle_Passive` is 1.000s — and
             * deriving the rest from it means the intermediate changes come out
             * proportional to how far the capsule has to move rather than being
             * three separately invented numbers. */
            float span = tuning.StandingHeight - tuning.ProneHeight;
            float rate = span > 0f ? span / tuning.StanceTraverseSeconds : 0f;

            float next = Mathf.MoveTowards(state.StanceHeight, targetHeight, rate * dt);

            if (next > state.StanceHeight)
            {
                /* Mid-transition growth has to be re-checked, because the world
                 * can change under a player who is already standing up — someone
                 * builds overhead, a door closes, a vehicle settles on them. The
                 * check above only cleared the height that was requested.
                 *
                 * When it fails, the destination drops back to the tallest stance
                 * the capsule has actually reached. That is self-correcting rather
                 * than merely safe: leaving the destination alone would strand the
                 * player at an intermediate height while being charged the speed
                 * and the jump rights of the stance they were heading for. */
                if (collider.Fits(state.Position,
                                  tuning.VolumeForHeight(state.StanceHeight),
                                  tuning.VolumeForHeight(next)))
                {
                    state.StanceHeight = next;
                }
                else
                {
                    state.Stance = StanceForHeight(state.StanceHeight, tuning);
                }
            }
            else
            {
                state.StanceHeight = next;
            }
        }

        /// <summary>
        /// The tallest stance whose capsule fits inside
        /// <paramref name="height"/>. Used to put the destination back somewhere
        /// consistent when standing up is interrupted.
        /// </summary>
        private static PlayerStance StanceForHeight(float height, MovementTuning tuning)
        {
            if (height >= tuning.StandingHeight) return PlayerStance.Standing;
            if (height >= tuning.CrouchingHeight) return PlayerStance.Crouching;
            return PlayerStance.Prone;
        }

        // ------------------------------------------------------------------
        // Gait and speed
        // ------------------------------------------------------------------

        /// <summary>
        /// Which gait the player gets this tick — which is not always the one
        /// they asked for.
        ///
        /// The refusals, each traceable to something in the source data rather
        /// than to preference:
        ///
        ///   Crouching and prone have one speed, so the gait keys are ignored
        ///   outside standing. The container has no crouch-run and no crawl-run.
        ///
        ///   Sprint is forward-only. `SprintNorth` exists for every weapon and no
        ///   other direction exists at all, across 1512 clips.
        ///
        ///   Sprint needs stamina and is refused while exhausted. Exhaustion is
        ///   in the container (`Male_Empty_IdleExhausted`); the numbers are not.
        ///
        ///   Walk beats sprint when both are asked for, so that a stuck sprint key
        ///   cannot override a deliberate walk.
        ///
        /// Returns Idle when there is no movement input, which matters to the
        /// animation layer rather than to the speed: SpeedFor is multiplied by a
        /// zero wish vector anyway.
        /// </summary>
        public static PlayerGait ResolveGait(PlayerMoveState state,
                                             PlayerTickInput input,
                                             Vector3 wish,
                                             MovementTuning tuning,
                                             bool transitioning)
        {
            if (wish.sqrMagnitude < InputDeadzone * InputDeadzone)
                return PlayerGait.Idle;

            // One speed per stance below standing.
            if (state.Stance != PlayerStance.Standing)
                return PlayerGait.Walk;

            if (input.Walk)
                return PlayerGait.Walk;

            if (!input.Sprint)
                return PlayerGait.Run;

            if (transitioning || state.Exhausted || state.Stamina <= 0f)
                return PlayerGait.Run;

            return IsForwardEnoughToSprint(wish, tuning) ? PlayerGait.Sprint : PlayerGait.Run;
        }

        /// <summary>
        /// Whether the movement input points close enough to straight ahead to
        /// sprint.
        ///
        /// Compared as a cosine against the forward axis, so no angle is ever
        /// reconstructed from the input — no Atan2, and nothing that could differ
        /// in the last bit between two machines running the same tick.
        /// </summary>
        private static bool IsForwardEnoughToSprint(Vector3 wish, MovementTuning tuning)
        {
            float length = wish.magnitude;
            if (length < InputDeadzone)
                return false;

            float cosInput = wish.z / length;
            return cosInput >= Mathf.Cos(tuning.SprintForwardDegrees * Mathf.Deg2Rad);
        }

        /// <summary>
        /// Speed multiplier for the direction being moved in: full ahead, reduced
        /// sideways, reduced further backwards.
        ///
        /// A lerp on the sideways component rather than an ellipse. The ellipse is
        /// the more principled shape and is not worth it here — this is blending
        /// between two numbers that are themselves not measured (see
        /// MovementTuning.StrafeScale), so the extra precision would be precision
        /// about a guess.
        ///
        /// Continuous across every boundary, which is the property that actually
        /// matters: a discontinuity at 45 degrees would make the speed jump as the
        /// player swung their aim, and under prediction each jump is a place the
        /// client and server can land on opposite sides.
        ///
        /// PUBLIC because the animator builder needs it. It places each directional
        /// clip in the blend tree at the velocity the player will actually reach
        /// heading that way, which is the gait speed through this scaling — so the
        /// tree lines up with the simulation instead of approximating it. Calling
        /// the same function rather than reimplementing the lerp is the point: a
        /// second copy would drift the moment either scalar is retuned, and the
        /// symptom would be feet sliding only when moving diagonally.
        /// </summary>
        public static float DirectionScale(Vector3 wish, MovementTuning tuning)
        {
            float length = wish.magnitude;
            if (length < InputDeadzone)
                return 1f;

            Vector3 unit = wish / length;

            float alongScale = unit.z >= 0f ? 1f : tuning.BackScale;
            return Mathf.Lerp(alongScale, tuning.StrafeScale, Mathf.Abs(unit.x));
        }

        // ------------------------------------------------------------------
        // Stamina
        // ------------------------------------------------------------------

        /// <summary>
        /// Drains stamina while sprinting, restores it otherwise, and maintains
        /// the exhausted latch.
        ///
        /// The regeneration DELAY is what stops sprint being unlimited. Without
        /// it, releasing sprint for a single tick starts recovery immediately, and
        /// a player who taps the key sprints indefinitely at a slight cost in top
        /// speed — which is not a subtle exploit, it is the dominant strategy.
        ///
        /// The exhausted LATCH is what stops sprint stuttering. At zero stamina
        /// with no latch, the first point of recovered stamina re-enables sprint,
        /// which immediately spends it, so the player oscillates on and off every
        /// few ticks and the animation flickers between two cycles.
        /// </summary>
        private static void UpdateStamina(ref PlayerMoveState state,
                                          PlayerGait gait,
                                          Vector3 wish,
                                          MovementTuning tuning,
                                          float dt)
        {
            bool sprinting = gait == PlayerGait.Sprint
                          && wish.sqrMagnitude >= InputDeadzone * InputDeadzone;

            if (sprinting)
            {
                state.Stamina -= tuning.SprintDrainPerSecond * dt;
                state.RegenDelay = tuning.StaminaRegenDelay;
            }
            else if (state.RegenDelay > 0f)
            {
                state.RegenDelay -= dt;
            }
            else
            {
                state.Stamina += tuning.StaminaRegenPerSecond * dt;
            }

            state.Stamina = Mathf.Clamp(state.Stamina, 0f, tuning.StaminaMax);

            if (state.Stamina <= 0f)
                state.Exhausted = true;
            else if (state.Exhausted &&
                     state.Stamina >= tuning.StaminaMax * tuning.ExhaustedRecoverFraction)
                state.Exhausted = false;
        }

        // ------------------------------------------------------------------
        // Collision
        // ------------------------------------------------------------------

        /// <summary>
        /// Moves by <paramref name="displacement"/>, sliding along whatever it
        /// meets rather than stopping dead, and removes the into-surface part of
        /// the velocity as it goes.
        ///
        /// Iterated rather than resolved once because sliding along one surface
        /// can drive the capsule into a second — an inside corner is the case
        /// that fails visibly, where a single pass slides along one wall and
        /// straight through the other. Each pass consumes some of the remaining
        /// motion, so the loop terminates on its own; the cap is there for the
        /// degenerate case of a crack narrow enough that every projection finds
        /// new geometry.
        ///
        /// Velocity is projected alongside position, and that is what stops a
        /// player held against a wall by held-down input from accumulating
        /// speed into it — otherwise the moment they turn away they are fired
        /// off at whatever magnitude had built up. It is also what lets gravity
        /// stop accumulating on contact with the ground.
        /// </summary>
        private static Vector3 SweepAndSlide(Vector3 position,
                                             Vector3 displacement,
                                             IMovementCollider collider,
                                             MovementTuning tuning,
                                             in MovementVolume volume,
                                             bool grounded,
                                             ref Vector3 velocity)
        {
            const int MaxPasses = 4;
            const float MinMove = 1e-5f;

            float groundCos = GroundCos(tuning);

            for (int pass = 0; pass < MaxPasses; pass++)
            {
                float distance = displacement.magnitude;
                if (distance < MinMove)
                    break;

                Vector3 direction = displacement / distance;

                if (!collider.Sweep(position, direction, distance + tuning.SkinWidth, volume,
                                    out MovementHit hit))
                {
                    position += displacement;
                    break;
                }

                // Stop a skin short of the surface rather than on it, so the
                // next tick's sweep starts from clear air.
                float travel = Mathf.Max(0f, hit.Distance - tuning.SkinWidth);

                /* Step-up goes here — before the slide, and only when the slide
                 * would otherwise be the answer.
                 *
                 * Three conditions, each ruling out a case where stepping is
                 * wrong rather than merely unnecessary:
                 *
                 *   grounded          a capsule in the air must not climb.
                 *   travel <= skin    the move is genuinely blocked. A hit the
                 *                     capsule still has room to approach is not
                 *                     an obstacle yet; it becomes one next tick,
                 *                     once the gap closes to the skin width.
                 *   wall-like normal  the top face of a low prop points up and is
                 *                     walkable already; it is the near-vertical
                 *                     edge face that stops the player, and that is
                 *                     the only thing worth stepping over.
                 *
                 * A failed attempt costs three sweeps and falls through to the
                 * slide, so real walls behave exactly as they did. */
                if (grounded &&
                    travel <= tuning.SkinWidth &&
                    hit.Normal.y < groundCos &&
                    TryStepUp(position, displacement, collider, tuning, volume, groundCos,
                              out Vector3 stepped, out Vector3 remaining))
                {
                    /* Velocity is deliberately not projected. Projecting it is
                     * what the slide does, and it is exactly what makes a 20cm
                     * fence stop a sprint dead — the whole point of stepping is
                     * that the player keeps their speed across the obstacle.
                     * Nothing is added to it either: the capsule is being lifted
                     * over something, not launched off it. */
                    position = stepped;
                    displacement = remaining;
                    continue;
                }

                position += direction * travel;

                /* Only a surface the motion is heading into can deflect it.
                 *
                 * The normal points out of the surface, so the into-surface case
                 * is a negative dot and is the only one worth projecting against.
                 * Zero or positive means the motion is tangential to the surface
                 * or already leaving it, and there is nothing there to slide
                 * along.
                 *
                 * What the guard is really protecting against is what projecting
                 * against a *non-opposing* normal does. For a normal of exactly
                 * -direction the projection annihilates the whole vector —
                 * displacement and velocity alike, every component, not merely
                 * the horizontal part — which reads in game as the player being
                 * welded to the first thing they touch. Sweep no longer returns
                 * such a hit, and this keeps that property local to the slide
                 * instead of resting on the collider to uphold it.
                 *
                 * When the guard does fire, displacement and velocity are left
                 * untouched: the pass has already advanced by travel, the loop is
                 * bounded, and carrying the motion forward unmodified is what
                 * stops a spurious contact costing the player their speed. */
                if (Vector3.Dot(direction, hit.Normal) < 0f)
                {
                    displacement = Vector3.ProjectOnPlane(direction * (distance - travel), hit.Normal);
                    velocity = Vector3.ProjectOnPlane(velocity, hit.Normal);
                }
            }

            return position;
        }

        /// <summary>
        /// Cosine of the steepest surface that still counts as ground.
        ///
        /// One definition, used by both the ground probe and the step-up landing
        /// test. They have to agree — a surface either is standable or is not —
        /// and two copies of a float comparison that are *meant* to be identical
        /// is how a client and a server end up on opposite sides of a threshold.
        /// </summary>
        private static float GroundCos(MovementTuning tuning) =>
            Mathf.Cos(tuning.MaxSlopeAngle * Mathf.Deg2Rad);

        /// <summary>
        /// Tries to lift the capsule over a low obstacle and set it down on the
        /// far side. Returns false and changes nothing when it cannot.
        ///
        /// Three sweeps in a fixed order — up, forward, down — and never any
        /// more. That is the determinism requirement, not a performance one:
        /// this runs inside the predicted tick and again for every replayed tick
        /// of a reconcile, so the work must be a function of the arguments alone.
        /// In particular there is no search. Retrying at progressively smaller
        /// heights until one fits would be the obvious way to make stepping feel
        /// forgiving, and it would be a loop whose trip count depends on float
        /// comparisons — which is exactly the thing that can terminate one tick
        /// earlier on the server than on the client. One height, one attempt.
        ///
        /// Everything it reads is an argument: position, displacement, tuning,
        /// the volume, and the collider that <see cref="IMovementCollider"/>
        /// guarantees is querying the world as of this tick. No Time, no Random,
        /// no transform.
        ///
        /// One step height for all three stances, which is a simplification worth
        /// naming: a prone player can climb the same 35cm kerb a standing one can.
        /// Splitting it per stance is a one-line change if crawling over obstacles
        /// reads wrong.
        /// </summary>
        private static bool TryStepUp(Vector3 position,
                                      Vector3 displacement,
                                      IMovementCollider collider,
                                      MovementTuning tuning,
                                      in MovementVolume volume,
                                      float groundCos,
                                      out Vector3 stepped,
                                      out Vector3 remaining)
        {
            stepped = position;
            remaining = Vector3.zero;

            /* Only the horizontal part is retried. The vertical part of this
             * tick's motion is gravity, and carrying it into a step would fight
             * the lift that is the entire manoeuvre. */
            Vector3 flat = new Vector3(displacement.x, 0f, displacement.z);
            float flatDistance = flat.magnitude;
            if (flatDistance < 1e-5f)
                return false;

            Vector3 flatDirection = flat / flatDistance;

            /* 1. Rise, limited by whatever is overhead.
             *
             * Clamped rather than abandoned: under a low overhang the player
             * should still step whatever room there is. Teleporting the full
             * StepHeight without this check would put the capsule inside the
             * ceiling, which ResolveOverlap would then have to dig it out of. */
            float rise = tuning.StepHeight;
            if (collider.Sweep(position, Vector3.up, rise + tuning.SkinWidth, volume,
                               out MovementHit ceiling))
                rise = Mathf.Max(0f, ceiling.Distance - tuning.SkinWidth);

            if (rise <= tuning.SkinWidth)
                return false;

            Vector3 raised = position + Vector3.up * rise;

            // 2. Retry the horizontal move from up there.
            float advanced;
            if (collider.Sweep(raised, flatDirection, flatDistance + tuning.SkinWidth, volume,
                               out MovementHit forward))
            {
                advanced = Mathf.Max(0f, forward.Distance - tuning.SkinWidth);
            }
            else
            {
                advanced = flatDistance;
            }

            // Still blocked at the raised height, so this is a wall and not a
            // step. Fall through to the slide, which is the right answer for it.
            if (advanced <= tuning.SkinWidth)
                return false;

            Vector3 ahead = raised + flatDirection * advanced;

            /* 3. Settle back down — by at most what was risen, never more.
             *
             * The bound is what stops this walking the player off a ledge: at the
             * lip of a drop the forward sweep finds nothing, and an unbounded
             * probe would happily reattach them several metres below. Falling is
             * the correct outcome there, and it is what happens when this
             * returns false. */
            if (!collider.Sweep(ahead, Vector3.down, rise + tuning.SkinWidth, volume,
                                out MovementHit landing))
                return false;

            // Landing on something too steep to stand on is not a step. Same
            // threshold as the ground probe, from the same function.
            if (landing.Normal.y < groundCos)
                return false;

            stepped = ahead + Vector3.down * Mathf.Max(0f, landing.Distance - tuning.SkinWidth);
            remaining = flatDirection * Mathf.Max(0f, flatDistance - advanced);
            return true;
        }

        /// <summary>
        /// Decides whether the player is standing on something, and settles them
        /// onto it.
        ///
        /// Only looks while descending. A probe that ran on the way up would
        /// find the floor the player is still inches above on the tick they
        /// jump, re-grounding them and cancelling the jump before it started —
        /// a bug that presents as jump working only intermittently, depending on
        /// where in the tick the press landed.
        ///
        /// The slope test is what separates ground from wall. A surface steeper
        /// than <see cref="MovementTuning.MaxSlopeAngle"/> leaves Grounded
        /// false, so it cannot be jumped from and gravity keeps pulling — the
        /// player slides down it, which SweepAndSlide already implements. The
        /// comparison runs on the normal's Y against the cosine of the limit, so
        /// no angle is ever reconstructed from a normal — no Acos, no Atan2, and
        /// no normalising a value that is already unit length.
        ///
        /// ---------------------------------------------------------------------
        /// HOW FAR IT LOOKS DEPENDS ON WHETHER THE PLAYER WAS ALREADY STANDING
        ///
        /// The long reach exists for ONE job: keeping a player attached to a
        /// downhill slope. Walking down an incline, each tick's horizontal step
        /// leaves the capsule slightly airborne, and a probe that only reached the
        /// skin width would report not-grounded, cut the jump and start a fall —
        /// which reads as bouncing down every hill.
        ///
        /// Applying it to a player who is genuinely IN THE AIR is a different thing
        /// wearing the same code, and it broke the jump. Descending from an apex,
        /// the capsule was teleported down as soon as the ground came within
        /// GroundProbeDistance — a 0.35m snap, which is more than half the 0.63m
        /// apex the jump reaches — and re-grounded there. The landing arrived early,
        /// instantly, and from a standing start rather than at the end of an arc:
        /// the last third of every jump simply did not happen.
        ///
        /// So the stick distance is for sticking, and an airborne capsule grounds on
        /// contact instead. Contact is all it needs, because SweepAndSlide has
        /// already done the work — a falling capsule is stopped a skin width short of
        /// whatever it lands on, with the into-surface velocity projected out — so by
        /// the time this runs a landed player is sitting exactly SkinWidth above the
        /// floor and a probe barely longer than that finds them.
        ///
        /// `state.Grounded` is the right test for which case this is, and reading it
        /// HERE is what makes it right: the jump above has already cleared it, so the
        /// tick a player jumps takes the airborne branch and cannot be stuck back
        /// down onto the floor it is leaving.
        /// </summary>
        private static void ProbeGround(ref PlayerMoveState state,
                                        IMovementCollider collider,
                                        MovementTuning tuning,
                                        in MovementVolume volume)
        {
            if (state.Velocity.y > 0f)
            {
                state.Grounded = false;
                return;
            }

            float reach = state.Grounded
                ? tuning.GroundProbeDistance + tuning.SkinWidth
                : tuning.SkinWidth * LandingReachSkins;

            if (!collider.Sweep(state.Position, Vector3.down, reach, volume, out MovementHit hit))
            {
                state.Grounded = false;
                return;
            }

            if (hit.Normal.y < GroundCos(tuning))
            {
                // Steep enough to be a wall. Not ground, so no snap and no
                // vertical reset: the fall continues and the slide handles it.
                state.Grounded = false;
                return;
            }

            state.Grounded = true;

            // Settle onto the surface, keeping the skin gap.
            state.Position.y -= Mathf.Max(0f, hit.Distance - tuning.SkinWidth);

            // Stop gravity accumulating while stood still. Only downward
            // velocity is cleared, so an upward impulse applied elsewhere in the
            // same tick survives.
            if (state.Velocity.y < 0f)
                state.Velocity.y = 0f;
        }
    }
}

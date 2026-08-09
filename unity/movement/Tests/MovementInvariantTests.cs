using System.Collections.Generic;
using System.Text;
using NUnit.Framework;
using Noth1z1.EditorTools;

namespace Noth1z1.Tests
{
    /// <summary>
    /// Drives <see cref="MovementSelfCheck"/> and reports each of its assertions
    /// as its own NUnit test case.
    ///
    /// WHY THIS IS A DRIVER AND NOT A REWRITE. The assertions themselves are not
    /// duplicated here, and deliberately so. MovementSelfCheck carries an
    /// analytic stub world, and what happened the one time that world disagreed
    /// with the real collider is the reason for this file: the prone capsule sank through the
    /// map while the stub-backed check passed, because the stub computed its
    /// bounds with the same wrong model as the code under test. A second
    /// hand-written copy of those assertions would be a third implementation of
    /// the same geometry and a third chance to encode the same misunderstanding.
    /// So this file adds no physics knowledge at all - it adds only reachability.
    ///
    /// Until now none of it was reachable. The movement code lived in
    /// Assembly-CSharp, an .asmdef test assembly cannot reference the predefined
    /// assemblies, and so `tools\test.cmd` ran over an empty suite and reported
    /// Passed. Three assembly definitions close that: Noth1z1.Movement holds the
    /// movement core, Noth1z1.Movement.Checks holds the self-check, and this
    /// assembly references both.
    /// </summary>
    [TestFixture]
    public sealed class MovementInvariantTests
    {
        /// <summary>
        /// The self-check is a pure function of MovementTuning.Default, so one run
        /// serves every case. Cached because NUnit may enumerate a test case
        /// source more than once, and re-running the whole simulation per case
        /// would be wasteful rather than wrong.
        /// </summary>
        private static MovementSelfCheck.Report _report;

        private static MovementSelfCheck.Report Report =>
            _report ??= MovementSelfCheck.Run();

        private static IEnumerable<TestCaseData> AllChecks()
        {
            MovementSelfCheck.Report report = Report;

            if (report.Total == 0)
            {
                // Yield an explicitly failing case rather than nothing. Returning
                // an empty sequence here would recreate the exact fault this
                // suite exists to prevent: a green run over no tests.
                yield return new TestCaseData((MovementSelfCheck.Check)null)
                    .SetName("MovementSelfCheck produced no assertions");
                yield break;
            }

            foreach (MovementSelfCheck.Check check in report.Checks)
            {
                yield return new TestCaseData(check).SetName(TestName(check.Name));
            }
        }

        [TestCaseSource(nameof(AllChecks))]
        public void Invariant(MovementSelfCheck.Check check)
        {
            Assert.That(check, Is.Not.Null,
                "MovementSelfCheck.Run() returned an empty report. The movement " +
                "assertions did not run at all - this is not a pass.");

            Assert.That(check.Pass, Is.True,
                string.IsNullOrEmpty(check.Detail) ? check.Name : check.Detail);
        }

        /// <summary>
        /// Guards the suite against silently emptying out. If the assembly
        /// definitions drift, or MovementSelfCheck stops populating its report,
        /// every generated case above disappears and the run would go green over
        /// nothing again. This one case cannot disappear with them.
        /// </summary>
        [Test]
        public void SelfCheckProducesAssertions()
        {
            Assert.That(Report.Total, Is.GreaterThan(0),
                "MovementSelfCheck.Run() produced no assertions at all.");
        }

        /// <summary>
        /// NUnit test names are also identifiers in the results XML, so strip the
        /// characters that break its parameterised-name parsing. The original
        /// name still travels in the failure message via Detail.
        /// </summary>
        private static string TestName(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return "unnamed";

            var sb = new StringBuilder(raw.Length);
            foreach (char c in raw)
            {
                switch (c)
                {
                    case ',': case '(': case ')': case '"': case '\'':
                    case '{': case '}': case '\\':
                        sb.Append(' ');
                        break;
                    default:
                        sb.Append(c);
                        break;
                }
            }
            return sb.ToString();
        }
    }
}

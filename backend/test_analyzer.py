import unittest

from backend.analyzer import AnalysisError, analyze_python_source


SAMPLE_VULNERABLE_PYTHON = """import os
import sqlite3
import subprocess

API_FALLBACK_SECRET = "sk_demo_99182_hardcoded_secret"

def get_user_sessions(user_id, active_cache={}):
    conn = sqlite3.connect("sessions.db")
    cursor = conn.cursor()
    query = f"SELECT * FROM sessions WHERE user_id = '{user_id}'"
    cursor.execute(query)
    rows = cursor.fetchall()
    if len(rows) == None:
        return []
    return rows

def run_diagnostic(host):
    try:
        output = subprocess.check_output(f"ping -c 1 {host}", shell=True)
        print("Diagnostic:", output)
        return eval(output.decode("utf-8"))
    except:
        return None
"""


class TestPythonAstAnalyzer(unittest.TestCase):
    def test_detects_all_severity_levels_with_accurate_lines(self) -> None:
        result = analyze_python_source(
            code=SAMPLE_VULNERABLE_PYTHON,
            language="python",
            file_name="services/auth_service.py",
        )
        self.assertEqual(result["status"], "blocked")
        self.assertEqual(result["engine"], "Python 3.11 AST Engine")
        by_rule = {f["ruleId"]: f for f in result["findings"]}

        # Critical
        self.assertIn("SEC-PY-001", by_rule)
        self.assertEqual(by_rule["SEC-PY-001"]["severity"], "critical")
        self.assertEqual(by_rule["SEC-PY-001"]["line"], 10)

        self.assertIn("SEC-PY-002", by_rule)
        self.assertEqual(by_rule["SEC-PY-002"]["severity"], "critical")
        self.assertEqual(by_rule["SEC-PY-002"]["line"], 21)

        # High
        self.assertIn("SEC-GEN-004", by_rule)
        self.assertEqual(by_rule["SEC-GEN-004"]["severity"], "high")
        self.assertEqual(by_rule["SEC-GEN-004"]["line"], 5)

        self.assertIn("REL-PY-010", by_rule)
        self.assertEqual(by_rule["REL-PY-010"]["severity"], "high")
        self.assertEqual(by_rule["REL-PY-010"]["line"], 7)

        self.assertIn("SEC-PY-003", by_rule)
        self.assertEqual(by_rule["SEC-PY-003"]["severity"], "high")
        self.assertEqual(by_rule["SEC-PY-003"]["line"], 19)

        # Medium
        self.assertIn("PERF-SQL-020", by_rule)
        self.assertEqual(by_rule["PERF-SQL-020"]["severity"], "medium")
        self.assertIn("REL-PY-011", by_rule)
        self.assertEqual(by_rule["REL-PY-011"]["severity"], "medium")

        # Low
        self.assertIn("STYLE-GEN-030", by_rule)
        self.assertEqual(by_rule["STYLE-GEN-030"]["severity"], "low")
        self.assertIn("STYLE-GEN-031", by_rule)
        self.assertEqual(by_rule["STYLE-GEN-031"]["severity"], "low")

    def test_clean_python_passes(self) -> None:
        clean_code = (
            "import sqlite3\n\n"
            "def fetch_user(conn: sqlite3.Connection, user_id: str) -> list:\n"
            "    cur = conn.execute('SELECT id, email FROM users WHERE id = ?', (user_id,))\n"
            "    return cur.fetchall()\n"
        )
        result = analyze_python_source(clean_code, language="python", file_name="clean.py")
        self.assertEqual(result["status"], "passed")
        self.assertEqual(result["findings"], [])
        self.assertEqual(result["qualityScore"], 100)

    def test_respects_enabled_rule_filter(self) -> None:
        result = analyze_python_source(
            code="print('hello')\n",
            language="python",
            enabled_rule_ids=[],
        )
        self.assertEqual(result["findings"], [])
        self.assertEqual(result["status"], "passed")

    def test_disabling_sec_py_002_prevents_eval_and_exec_findings(self) -> None:
        code = (
            "def unsafe(payload, cache={}):\n"
            "    a = eval(payload)\n"
            "    exec('x = 1')\n"
            "    return a\n"
        )
        # SEC-PY-002 disabled, REL-PY-010 still enabled
        disabled_result = analyze_python_source(
            code=code,
            language="python",
            enabled_rule_ids=["REL-PY-010"],
        )
        disabled_rule_ids = [f["ruleId"] for f in disabled_result["findings"]]
        self.assertNotIn("SEC-PY-002", disabled_rule_ids)
        self.assertIn("REL-PY-010", disabled_rule_ids)

        # Re-enabling SEC-PY-002 restores eval() and exec() findings
        enabled_result = analyze_python_source(
            code=code,
            language="python",
            enabled_rule_ids=["REL-PY-010", "SEC-PY-002"],
        )
        sec_002_findings = [
            f for f in enabled_result["findings"] if f["ruleId"] == "SEC-PY-002"
        ]
        self.assertEqual(len(sec_002_findings), 2)
        self.assertEqual([f["line"] for f in sec_002_findings], [2, 3])
        self.assertEqual(enabled_result["status"], "blocked")

    def test_raises_syntax_error(self) -> None:
        with self.assertRaises(AnalysisError) as ctx:
            analyze_python_source("def broken(:\n    pass\n", language="python")
        self.assertEqual(ctx.exception.code, "SYNTAX_ERROR")
        self.assertEqual(ctx.exception.status_code, 422)
        self.assertEqual(ctx.exception.line, 1)

    def test_rejects_empty_input(self) -> None:
        with self.assertRaises(AnalysisError) as ctx:
            analyze_python_source("   \n", language="python")
        self.assertEqual(ctx.exception.code, "EMPTY_INPUT")
        self.assertEqual(ctx.exception.status_code, 400)

    def test_rejects_non_python_honestly(self) -> None:
        with self.assertRaises(AnalysisError) as ctx:
            analyze_python_source("const x: number = 1;", language="typescript")
        self.assertEqual(ctx.exception.code, "UNSUPPORTED_LANGUAGE")
        self.assertEqual(ctx.exception.status_code, 422)


if __name__ == "__main__":
    unittest.main()

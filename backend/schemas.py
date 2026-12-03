from typing import Dict, List, Literal, Optional
from pydantic import BaseModel, Field

Severity = Literal["critical", "high", "medium", "low"]
RuleCategory = Literal["Security", "Reliability", "Performance", "Maintainability"]
CodeLanguage = Literal["python", "typescript", "go", "sql"]
ReviewStatus = Literal["blocked", "changes-requested", "passed"]


class AnalyzeRequest(BaseModel):
    code: str = Field(..., min_length=1, max_length=200_000)
    language: CodeLanguage = "python"
    file_name: str = Field(default="untitled.py", max_length=260)
    enabled_rule_ids: Optional[List[str]] = None
    rule_severities: Optional[Dict[str, Severity]] = None


class CodeFinding(BaseModel):
    id: str
    ruleId: str
    title: str
    severity: Severity
    category: RuleCategory
    line: int
    column: int
    lineContent: str
    description: str
    recommendation: str
    suggestedFix: Optional[str] = None


class AnalyzeResponse(BaseModel):
    id: str
    title: str
    fileName: str
    language: CodeLanguage
    source: str
    engine: str
    timestamp: str
    linesAnalyzed: int
    durationMs: int
    qualityScore: int
    code: str
    findings: List[CodeFinding]
    status: ReviewStatus


class HealthResponse(BaseModel):
    status: Literal["ok"]
    engine: str
    pythonVersion: str

"""Validate the Phase 0 schemas and reference examples offline."""
import json
from pathlib import Path

import yaml
from jsonschema import Draft202012Validator, FormatChecker

root = Path(__file__).parent
spec = yaml.safe_load((root / "openapi.yaml").read_text())
cases = json.loads((root / "cases.json").read_text())
operations = {item["post"]["operationId"]: item["post"] for item in spec["paths"].values()}
assert len(operations) == len(cases) == len(spec["paths"])
assert set(operations) == {case["op"] for case in cases}


def validator(message):
    schema = message["content"]["application/json"]["schema"]
    Draft202012Validator.check_schema(schema)
    return Draft202012Validator(schema, format_checker=FormatChecker())


for case in cases:
    op = operations[case["op"]]
    assert ("id" in case) == any(p["name"] == "id" for p in op["parameters"])
    request = validator(op["requestBody"])
    request.validate(case["body"])
    for change in [case["invalid"], {"role": "Manager"}, {"companyId": "other"}]:
        if request.is_valid({**case["body"], **change}):
            raise ValueError((case["op"], change))
    responses = op["responses"]
    validator(responses["default"]).validate({"code": "STALE_VERSION", "requestId": "demo"})
    validator(responses.get("201", responses.get("200"))).validate(case["expected"])
    print(case["op"], "request, response and invalid inputs passed")

fixtures = {case["op"]: case["expected"] for case in cases}
assert fixtures["checkout"]["total"] - 10000 == fixtures["pickupCredit"]["balance"]
assert fixtures["receive"]["total"] == 10000 + 1800
pay = fixtures["preparePayroll"]["lines"][0]
assert pay["gross"] == pay["base"] + 5000 + 500 + 1000 + 4000
assert pay["net"] == pay["gross"] - pay["staffEPF"] - 1500 - 300 - 5000
assert pay["cost"] == pay["gross"] + pay["employerEPF"] + pay["employerETF"]

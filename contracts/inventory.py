"""Compare the reviewed navigation, export sites and browser identifiers to a frontend checkout."""
import json
import re
import sys
from pathlib import Path

root = Path(sys.argv[1]) / "src"
here = Path(__file__).parent
erp = (root / "commerce/erp/ERP.jsx").read_text().split("const sections = [", 1)[1].split("const compact", 1)[0]
pages = dict(re.findall(r"\['([\w-]+)', '([^']+)',", erp))
groups = {
    "Workspace": "dashboard approvals owner notifications history shared",
    "Sales": "pos orders offers sales quotes returns trade",
    "Customers": "crm customers loyalty engagement",
    "Delivery": "routes dispatch",
    "Inventory": "serials warehouse inventory tyre-care tyre-categories batches alerts movements",
    "Supply": "sourcing purchases suppliers supLedger",
    "Service": "garage claims service",
    "Accounts": "tills banking cheques ledgers credit books petty taxes finance treasury",
    "Management": "financials authorise performance profit insights builder reports planning",
    "People": "payroll",
    "Company": "settings subscription",
}
owners = {key: group for group, names in groups.items() for key in names.split()}
if set(owners) != set(pages) or not pages:
    raise ValueError(sorted(set(owners) ^ set(pages)))
result = {"erp": [], "storageReferences": {}, "fileActions": {}}
for key, label in pages.items():
    result["erp"].append({"screen": key, "label": label, "module": owners[key],
                          "read": "/branches/{branch}/" + key})
for path in sorted(root.rglob("*")):
    if path.suffix not in {".jsx", ".tsx", ".js", ".ts"}:
        continue
    source = path.read_text()
    name = path.relative_to(root.parent).as_posix()
    for key in sorted(set(re.findall(r"(?:hmtp|genx):[A-Za-z0-9:_-]+", source))):
        result["storageReferences"].setdefault(key, []).append(name)
    for number, line in enumerate(source.splitlines(), 1):
        for action in re.findall(r"\bcsv=|\bexportCSV\(|\bdownload\(|\bwindow.print\(|\baccept=.*?csv|[\w-]+\.json['\"]", line):
            result["fileActions"].setdefault(name, []).append([number, action])
snapshot = here / "inventory.json"
if "--write" in sys.argv:
    snapshot.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n")
elif result != json.loads(snapshot.read_text()):
    raise ValueError("Frontend inventory changed. Review the differences before updating the snapshot.")
print(len(pages), "navigation entries,", len(result["storageReferences"]), "storage references,", len(result["fileActions"]), "files with export or import markers")

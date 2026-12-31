import json
import unittest
from preview import preview


def branch():
    return dict(branchId="B1", revision=0, settings={}, products=[{"id":"T1"}],
                docs=[], customers=[], cash=[], history=[])


class PreviewTests(unittest.TestCase):
    def test_branch_scope(self):
        raw = json.dumps(dict(branch(), branchId="HQ", branches=[branch()], ops=[])).encode()
        result = preview(raw)
        self.assertEqual([item["branch"] for item in result["branches"]], ["HQ", "B1"])
        self.assertEqual(result["branches"][1]["counts"]["products"], 1)
        self.assertEqual(result, preview(raw))

    def test_bad_inputs(self):
        for patch in [dict(revision=True), dict(revision=-1), dict(revision=2**53),
                      dict(products=[{"id":"A"}, {"id":"A"}]), dict(ops=None),
                      dict(branches=[branch(), branch()]), dict(branches=[dict(branch(), branches=[branch()])]),
                      dict(branches=[dict(branch(), branchId="HQ")]), dict(history=[{}])]:
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                preview(json.dumps(dict(branch(), **patch)).encode())
        for raw in [b"{", b'{"a":1,"a":2}']:
            with self.assertRaises(ValueError):
                preview(raw)

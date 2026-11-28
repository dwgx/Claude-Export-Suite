"""Verify transport manifests without extracting or authenticating account history."""
import hashlib
import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from archive import ArchiveError, verify_archive, build_archive

class VerifyTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)
    def pack(self, files, manifest=None, name="input.zip"):
        p=self.root/name
        with zipfile.ZipFile(p,"w") as z:
            for n,b in files:z.writestr(n,b)
            if manifest is not None:z.writestr("SHA256SUMS",manifest)
        return p
    def manifest(self, files):
        return "".join(hashlib.sha256(b).hexdigest()+"  "+n+"\n" for n,b in files)
    def test_manifest_exact_set_and_independent_verification(self):
        files=[("capture.json",b'{"format":"claude-export-suite-capture","version":1,"captures":[]}'),("readable/transcript.md",b"synthetic")]
        p=self.pack(files,self.manifest(files))
        receipt=verify_archive(p)
        self.assertEqual(receipt["members_verified"],2)
        self.assertEqual(receipt["account_completeness"],"unverified")
        self.assertFalse(receipt["origin_authenticated"])
        out=self.root/"output.zip"
        build_archive([p],out)
        self.assertGreater(verify_archive(out)["members_verified"],0)
    def test_same_length_corruption_rejected_before_merge(self):
        files=[("capture.json",b'{"format":"claude-export-suite-capture","version":1,"captures":[]}'),("view.md",b"good")]
        p=self.pack([files[0],("view.md",b"evil")],self.manifest(files))
        with self.assertRaises(ArchiveError):verify_archive(p)
        out=self.root/"output.zip"
        with self.assertRaises(ArchiveError):build_archive([p],out)
        self.assertFalse(out.exists())
    def test_extra_missing_duplicate_manifest_and_case_collision(self):
        f=[("a",b"a"),("b",b"b")]
        for i,(files,sums) in enumerate([(f,self.manifest(f[:1])),(f[:1],self.manifest(f)),(f,self.manifest(f)+self.manifest(f[:1])),([("a",b"a"),("A",b"b")],self.manifest([("a",b"a"),("A",b"b")]))]):
            p=self.pack(files,sums,name=f"bad-{i}.zip")
            with self.assertRaises(ArchiveError):verify_archive(p)
    def test_legacy_absence_is_not_verified_but_merge_compatible(self):
        p=self.pack([("capture.json",b'{"format":"claude-export-suite-capture","version":1,"captures":[]}')])
        with self.assertRaises(ArchiveError):verify_archive(p)
        out=self.root/"legacy-output.zip"
        build_archive([p],out)
        self.assertTrue(out.is_file())
    def test_manifest_path_traversal_rejected(self):
        p=self.pack([("../bad",b"x")],self.manifest([("../bad",b"x")]))
        with self.assertRaises(ArchiveError):verify_archive(p)

if __name__=="__main__":unittest.main()

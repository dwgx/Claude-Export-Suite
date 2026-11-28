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


    def archive_set(self, sources, name="set.zip", modify=None):
        rows=[]
        files=[]
        for i, source in enumerate(sources,1):
            path=f"sources/source-{i:03d}.zip"
            rows.append({"path":path,"bytes":len(source),"sha256":hashlib.sha256(source).hexdigest()})
            files.append((path,source))
        manifest={"format":"claude-export-suite-archive-set","version":1,"source_count":len(rows),"sources":rows}
        if modify:modify(manifest)
        files += [("archive-set.json",json.dumps(manifest).encode()),("README.txt",b"synthetic archive set")]
        return self.pack(files,self.manifest(files),name=name)
    def test_archive_set_retains_independent_sources_and_imports_without_extraction(self):
        f=[("capture.json",b'{"format":"claude-export-suite-capture","version":1,"captures":[]}')]
        a=self.pack(f,self.manifest(f),"a.zip").read_bytes()
        b=self.pack(f+[("reading.md",b"synthetic second")],self.manifest(f+[("reading.md",b"synthetic second")]),"b.zip").read_bytes()
        p=self.archive_set([a,b])
        result=verify_archive(p)
        self.assertEqual(result["inner_sources_verified"],2)
        self.assertEqual(result["account_completeness"],"unverified")
        out=self.root/"combined.zip"
        build_archive([p],out)
        self.assertGreater(verify_archive(out)["members_verified"],0)
        with zipfile.ZipFile(p) as z:
            self.assertEqual(z.read("sources/source-001.zip"),a)
            self.assertEqual(z.read("sources/source-002.zip"),b)
    def test_archive_set_rejects_bad_inner_manifest_and_claimed_source_hash(self):
        f=[("capture.json",b'{"format":"claude-export-suite-capture","version":1,"captures":[]}')]
        good=self.pack(f,self.manifest(f),"good.zip").read_bytes()
        bad=self.pack(f,None,"bad.zip").read_bytes()
        for i, (sources,modify) in enumerate([([good,bad],None),([good,good],lambda m:m["sources"][0].update({"sha256":"0"*64}))]):
            p=self.archive_set(sources,name=f"bad-set-{i}.zip",modify=modify)
            with self.assertRaises(ArchiveError):verify_archive(p)
            out=self.root/f"bad-output-{i}.zip"
            with self.assertRaises(ArchiveError):build_archive([p],out)
            self.assertFalse(out.exists())
    def test_archive_set_rejects_nested_archive_set(self):
        f=[("capture.json",b'{"format":"claude-export-suite-capture","version":1,"captures":[]}')]
        good=self.pack(f,self.manifest(f),"native.zip").read_bytes()
        inner=self.archive_set([good,good],"inner.zip").read_bytes()
        outer=self.archive_set([good,inner],"outer.zip")
        with self.assertRaises(ArchiveError):verify_archive(outer)
        out=self.root/"nested-output.zip"
        with self.assertRaises(ArchiveError):build_archive([outer],out)
        self.assertFalse(out.exists())

    def test_archive_set_rejects_inconsistent_raw_body_despite_valid_nested_manifests(self):
        import base64
        row={"id":"synthetic_capture","bytes":4,"body_base64":base64.b64encode(b"evil").decode(),"export_sha256":hashlib.sha256(b"good").hexdigest()}
        doc={"format":"claude-export-suite-capture","version":1,"captures":[row]}
        f=[("capture.json",json.dumps(doc).encode())]
        bad=self.pack(f,self.manifest(f),"raw-bad.zip").read_bytes()
        p=self.archive_set([bad,bad])
        with self.assertRaises(ArchiveError):verify_archive(p)
        out=self.root/"raw-bad-output.zip"
        with self.assertRaises(ArchiveError):build_archive([p],out)
        self.assertFalse(out.exists())

if __name__=="__main__":unittest.main()

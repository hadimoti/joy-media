import json,os,pathlib,subprocess,sys,tempfile,unittest
GUARD=pathlib.Path(__file__).with_name('owned_speech_scratch.py');NONCE='c'*64

def start(parent):
 p=subprocess.Popen([sys.executable,'-I','-S','-B',str(GUARD),parent],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
 p.stdin.write((NONCE+'\n').encode());p.stdin.flush();return p

def line(p,prefix):
 text=p.stdout.readline().decode().strip();assert text.startswith(prefix),text
 d=json.loads(text[len(prefix):]);assert d['nonce']==NONCE and d['guardPid']==p.pid;return d

class ScratchTests(unittest.TestCase):
 def test_private_scratch_cleans_only_owned_tree(self):
  with tempfile.TemporaryDirectory(prefix='joy-scratch-parent-') as parent:
   sentinel=pathlib.Path(parent)/'foreign';sentinel.write_text('safe')
   p=start(parent);ready=line(p,'JOY_SPEECH_SCRATCH_READY ');root=pathlib.Path(ready['path'])
   if os.name == 'posix': self.assertEqual(root.stat().st_mode & 0o777,0o700)
   (root/'nested').mkdir();(root/'nested'/'private').write_text('secret')
   if os.name == 'posix': (root/'redirect').symlink_to(sentinel)
   else:
    with self.assertRaises(OSError): os.rename(root,root.with_name(root.name+'-moved'))
   p.stdin.write(b'cleanup\n');p.stdin.flush();line(p,'JOY_SPEECH_SCRATCH_CLEAN ');self.assertEqual(p.wait(timeout=5),0)
   self.assertFalse(root.exists());self.assertEqual(sentinel.read_text(),'safe');p.stdin.close();p.stdout.close();p.stderr.close()
 @unittest.skipUnless(os.name == 'posix', 'POSIX mode test')
 def test_rejects_untrusted_parent_before_ready(self):
  with tempfile.TemporaryDirectory(prefix='joy-scratch-unsafe-') as parent:
   os.chmod(parent,0o777)
   try:
    p=start(parent);p.stdin.close();self.assertEqual(p.wait(timeout=5),125);self.assertNotIn(b'READY',p.stdout.read());p.stdout.close();p.stderr.close()
   finally:os.chmod(parent,0o700)
 @unittest.skipUnless(os.name == 'posix', 'Windows preservation tested in isolated parent')
 def test_eof_preserves_private_work(self):
  with tempfile.TemporaryDirectory(prefix='joy-scratch-preserve-') as parent:
   p=start(parent);ready=line(p,'JOY_SPEECH_SCRATCH_READY ');root=pathlib.Path(ready['path']);(root/'private').write_text('preserve')
   p.stdin.close();self.assertEqual(p.wait(timeout=5),0);self.assertEqual((root/'private').read_text(),'preserve');p.stdout.close();p.stderr.close()
if __name__=='__main__':unittest.main()

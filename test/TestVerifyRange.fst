module TestVerifyRange

let _ = assert False
let y = assert (Set.equal (Set.singleton 0) (Set.singleton 0))
let _ = assert False

#push-options "--z3rlimit 30"
let z () = 
  assert (Set.equal (Set.singleton 0) (Set.singleton 0))
#pop-options
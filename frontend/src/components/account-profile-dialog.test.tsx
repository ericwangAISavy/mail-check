import {afterEach,expect,it,vi} from "vitest"
import {cleanup,fireEvent,render,screen,waitFor} from "@testing-library/react"
import {api,request} from "@/lib/api"
import {ToastProvider} from "@/components/common"
import AccountProfileDialog from "./account-profile-dialog"
vi.mock("@/lib/api", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/api")>(),api:{post:vi.fn()},request:vi.fn()}))
afterEach(()=>{cleanup();vi.resetAllMocks()})

it("loads existing profile text and saves an edit",async()=>{
  vi.mocked(request).mockResolvedValue({text:"Jamie Rivera",resume:null})
  vi.mocked(api.post).mockResolvedValue({ok:true})
  const saved=vi.fn(),close=vi.fn()
  render(<ToastProvider><AccountProfileDialog open onOpenChange={close} accountId={5} accountLabel="Personal" onSaved={saved}/></ToastProvider>)
  await screen.findByDisplayValue("Jamie Rivera")
  fireEvent.change(screen.getByLabelText("Profile info"),{target:{value:"Jamie Rivera\njamie@example.test"}})
  fireEvent.click(screen.getByRole("button",{name:"Save"}))
  await waitFor(()=>expect(api.post).toHaveBeenCalledWith("/api/accounts/5/profile",{text:"Jamie Rivera\njamie@example.test"}))
  await waitFor(()=>expect(saved).toHaveBeenCalledOnce())
  expect(close).toHaveBeenCalledWith(false)
})

it("uploads a resume as base64 and only offers Remove once one exists",async()=>{
  vi.mocked(request).mockResolvedValue({text:null,resume:null})
  vi.mocked(api.post).mockResolvedValue({revision:"abc123"})
  render(<ToastProvider><AccountProfileDialog open onOpenChange={()=>{}} accountId={5} accountLabel="Personal" onSaved={()=>{}}/></ToastProvider>)
  await screen.findByText("No resume uploaded yet.")
  expect(screen.queryByRole("button",{name:"Remove"})).toBeNull()
  const file=new File([new Uint8Array([1,2,3])],"resume.pdf",{type:"application/pdf"})
  const input=document.querySelector('input[type="file"]') as HTMLInputElement
  fireEvent.change(input,{target:{files:[file]}})
  await waitFor(()=>expect(api.post).toHaveBeenCalledWith("/api/accounts/5/resume",{filename:"resume.pdf",content_type:"application/pdf",data:"AQID"}))
  await screen.findByRole("button",{name:"Remove"})
})

import {afterEach, expect, it, vi} from "vitest"
import {cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react"
import {QueryClient, QueryClientProvider} from "@tanstack/react-query"
import {ToastProvider} from "@/components/common"
import {api, ApiError, request, getWorkspaceIdentity} from "@/lib/api"
import ReplyComposer from "./reply-composer"
vi.mock("@/lib/api", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/api")>(),api:{post:vi.fn(),reader:vi.fn()},request:vi.fn(),getWorkspaceIdentity:vi.fn()}))
vi.mock("./outlook-dialog",()=>({default:()=>null}))
const clients: QueryClient[]=[]
afterEach(()=>{cleanup();clients.forEach(c=>c.clear());clients.length=0;localStorage.clear();vi.resetAllMocks()})
const context={from:"me@outlook.com",to:["recruiter@example.test"],cc:[],subject:"Re: Interview"}
function mount(pk=1,messageId?:string){const client=new QueryClient({defaultOptions:{queries:{retry:false}}});clients.push(client);return render(<QueryClientProvider client={client}><ToastProvider><ReplyComposer pk={pk} messageId={messageId} accountLabel="Personal" mode="reply" onModeChange={()=>{}} replies={[]}/></ToastProvider></QueryClientProvider>)}
it("previews the original inbox and recipient, sends only explicitly, and clears its draft",async()=>{
 vi.mocked(request).mockResolvedValue(context);vi.mocked(api.post).mockResolvedValue({ok:true,done:false})
 mount();await screen.findByDisplayValue("recruiter@example.test")
 expect(screen.getByDisplayValue("me@outlook.com")).toBeTruthy()
 expect(api.post).not.toHaveBeenCalled()
 fireEvent.change(screen.getByRole("textbox",{name:"Your reply"}),{target:{value:"Monday works."}})
 fireEvent.click(screen.getByRole("button",{name:"Send"}))
 await waitFor(()=>expect(api.post).toHaveBeenCalledWith("/api/messages/1/reply",expect.objectContaining({body:"Monday works.",mode:"reply",mark_done:false,operation:expect.any(String)})))
 await waitFor(()=>expect((screen.getByRole("textbox",{name:"Your reply"}) as HTMLTextAreaElement).value).toBe(""))
 expect(localStorage.getItem("mailcheck:reply:Personal:1")).toBeNull()
})
it("keeps drafts separate per message and preserves text after a send failure",async()=>{
 vi.mocked(request).mockResolvedValue(context);vi.mocked(api.post).mockRejectedValue(new Error("Microsoft unavailable"))
 const first=mount();await screen.findByDisplayValue("recruiter@example.test")
 fireEvent.change(screen.getByRole("textbox",{name:"Your reply"}),{target:{value:"Keep my draft"}})
 fireEvent.click(screen.getByRole("button",{name:"Send & Done"}))
 expect(await screen.findByText("Microsoft unavailable")).toBeTruthy()
 expect((screen.getByRole("textbox",{name:"Your reply"}) as HTMLTextAreaElement).value).toBe("Keep my draft")
 first.unmount();const second=mount(2);await screen.findByDisplayValue("recruiter@example.test")
 expect((screen.getByRole("textbox",{name:"Your reply"}) as HTMLTextAreaElement).value).toBe("")
 second.unmount();mount(1);await screen.findByDisplayValue("recruiter@example.test")
 expect((screen.getByRole("textbox",{name:"Your reply"}) as HTMLTextAreaElement).value).toBe("Keep my draft")
})


it("locks a lost send response and reconciles the original operation instead of duplicating",async()=>{
 vi.mocked(request).mockResolvedValue(context);vi.mocked(api.post).mockRejectedValue(new TypeError("Failed to fetch"))
 mount();await screen.findByDisplayValue("recruiter@example.test")
 fireEvent.change(screen.getByRole("textbox",{name:"Your reply"}),{target:{value:"One reply only"}})
 fireEvent.click(screen.getByRole("button",{name:"Send & Done"}))
 await screen.findByText("Failed to fetch")
 expect((screen.getByRole("textbox",{name:"Your reply"}) as HTMLTextAreaElement).disabled).toBe(true)
 expect((screen.getByRole("button",{name:"Send"}) as HTMLButtonElement).disabled).toBe(true)
 const original=vi.mocked(api.post).mock.calls[0][1] as {operation:string}
 vi.mocked(api.reader).mockResolvedValue({message:{} as any,body_html:"",replies:[{operation:original.operation,body:"One reply only",mode:"reply",status:"sent",created_at:"2026-10-22T20:00:00Z",sent_at:"2026-10-22T20:00:00Z",recipients:"{}",error:""}]})
 fireEvent.click(screen.getByRole("button",{name:"Check send status"}))
 await waitFor(()=>expect((screen.getByRole("textbox",{name:"Your reply"}) as HTMLTextAreaElement).value).toBe(""))
 expect(api.post).toHaveBeenCalledTimes(1)
})

it("locks transport failures from the API and retries the unchanged send operation",async()=>{
 vi.mocked(request).mockResolvedValue(context)
 vi.mocked(api.post).mockRejectedValueOnce(new ApiError("Could not connect to OfferPath. Check whether the action completed before trying again.",0)).mockResolvedValueOnce({ok:true})
 mount(1,"<original-message@example.test>");await screen.findByDisplayValue("recruiter@example.test")
 fireEvent.change(screen.getByRole("textbox",{name:"Your reply"}),{target:{value:"Send exactly once"}})
 fireEvent.click(screen.getByRole("button",{name:"Send & Done"}))
 await screen.findByText(/Could not connect to OfferPath/)
 expect(screen.getByRole("textbox",{name:"Your reply"})).toHaveProperty("disabled",true)
 expect(screen.getByRole("button",{name:"Send"})).toHaveProperty("disabled",true)
 const original=vi.mocked(api.post).mock.calls[0][1]
 expect(original).toEqual(expect.objectContaining({expected_message_id:"<original-message@example.test>",expected_account_label:"Personal"}))
 fireEvent.click(screen.getByRole("button",{name:"Retry original send safely"}))
 await waitFor(()=>expect(api.post).toHaveBeenCalledTimes(2))
 expect(vi.mocked(api.post).mock.calls[1][1]).toEqual(original)
})

it("binds replies without a message ID to the displayed account identity",async()=>{
 vi.mocked(request).mockResolvedValue(context);vi.mocked(api.post).mockResolvedValue({ok:true})
 mount();await screen.findByDisplayValue("recruiter@example.test")
 fireEvent.change(screen.getByLabelText("Your reply"),{target:{value:"Account guarded reply"}})
 fireEvent.click(screen.getByRole("button",{name:"Send"}))
 await waitFor(()=>expect(api.post).toHaveBeenCalledWith("/api/messages/1/reply",expect.objectContaining({expected_account_label:"Personal"})))
 expect(vi.mocked(api.post).mock.calls[0][1]).not.toHaveProperty("expected_message_id")
})


it("safe retries preserve the original request and unlock after confirmed acceptance",async()=>{
 localStorage.setItem("mailcheck:reply:Personal:1",JSON.stringify({body:"Previous reply-all draft",mode:"reply_all",operation:"88f217ea-8a48-4f35-9f3d-cce368533630"}))
 vi.mocked(request).mockResolvedValue(context)
 vi.mocked(api.post).mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce({ok:true,done:true})
 mount();await screen.findByDisplayValue("recruiter@example.test")
 fireEvent.change(screen.getByRole("textbox",{name:"Your reply"}),{target:{value:"Send once"}})
 fireEvent.click(screen.getByRole("button",{name:"Send & Done"}))
 await screen.findByText("Failed to fetch")
 const original=vi.mocked(api.post).mock.calls[0][1]
 fireEvent.click(screen.getByRole("button",{name:"Retry original send safely"}))
 await waitFor(()=>expect(api.post).toHaveBeenCalledTimes(2))
 expect(vi.mocked(api.post).mock.calls[1][1]).toEqual(original)
 await waitFor(()=>expect((screen.getByRole("textbox",{name:"Your reply"}) as HTMLTextAreaElement).disabled).toBe(false))
})

it("never restores a reply draft from another workspace with the same account and message ID",async()=>{
 vi.mocked(request).mockResolvedValue(context)
 vi.mocked(getWorkspaceIdentity).mockReturnValue("bob")
 localStorage.setItem("offerpath:alice:mailcheck:reply:Personal:1",JSON.stringify({body:"Alice private draft",operation:"alice-operation",mode:"reply"}))
 mount();await screen.findByDisplayValue("recruiter@example.test")
 expect(screen.getByLabelText("Your reply")).toHaveProperty("value","")
 expect(screen.queryByDisplayValue("Alice private draft")).toBeNull()
})

it("offers manual replies without assistant controls or assistant API requests",async()=>{
 vi.mocked(request).mockResolvedValue(context)
 mount();await screen.findByDisplayValue("recruiter@example.test")
 expect(screen.queryByRole("region",{name:"Reply assistant"})).toBeNull()
 expect(screen.queryByText("Draft with assistant")).toBeNull()
 expect(vi.mocked(request).mock.calls.every(([url])=>!String(url).includes("/api/agent/"))).toBe(true)
 expect(screen.getByRole("textbox",{name:"Your reply"})).toBeTruthy()
})

const pdf=(name="cv.pdf",size=2048)=>new File([new Uint8Array(size)],name,{type:"application/pdf"})
function stageApi(){
 vi.mocked(request).mockImplementation(async(url:string,init?:RequestInit)=>{
  if(String(url).includes("/reply?"))return context
  if(init?.method==="POST"){const name=decodeURIComponent(String(url).split("name=")[1]);return {id:`staged-${name}`,name,size:(init.body as File).size,content_type:"application/pdf"}}
  return {ok:true}
 })
}
const chooseFiles=(...files:File[])=>fireEvent.change(screen.getByTestId("reply-file-input"),{target:{files}})

it("attaches files like Outlook: tile with size, sent with the reply, removable",async()=>{
 stageApi();vi.mocked(api.post).mockResolvedValue({ok:true})
 mount();await screen.findByDisplayValue("recruiter@example.test")
 chooseFiles(pdf("cv.pdf",2048),pdf("letter.pdf",3 * 1024 * 1024))
 expect(await screen.findByText("2 KB")).toBeTruthy()
 expect(screen.getByText("3.0 MB")).toBeTruthy()
 expect(screen.getByRole("status").textContent).toContain("2 files")
 expect(vi.mocked(request)).toHaveBeenCalledWith("/api/messages/1/reply/attachments?name=cv.pdf",expect.objectContaining({method:"POST",headers:{"Content-Type":"application/pdf"}}))
 fireEvent.click(screen.getByRole("button",{name:"Remove letter.pdf"}))
 await waitFor(()=>expect(vi.mocked(request)).toHaveBeenCalledWith("/api/messages/1/reply/attachments/staged-letter.pdf",{method:"DELETE"}))
 expect(screen.queryByText("letter.pdf")).toBeNull()
 const send=screen.getByRole("button",{name:"Send"}) as HTMLButtonElement
 expect(send.disabled).toBe(false) // a message can be only its files
 fireEvent.click(send)
 await waitFor(()=>expect(api.post).toHaveBeenCalledWith("/api/messages/1/reply",expect.objectContaining({body:"",attachments:["staged-cv.pdf"]})))
 await waitFor(()=>expect(screen.queryByText("cv.pdf")).toBeNull())
})

it("refuses files over the limit before uploading and says why",async()=>{
 stageApi();mount();await screen.findByDisplayValue("recruiter@example.test")
 const huge=pdf("big.pdf");Object.defineProperty(huge,"size",{value:21*1024*1024})
 chooseFiles(huge,pdf("empty.pdf",0))
 expect((await screen.findByRole("alert")).textContent).toMatch(/"big.pdf" is larger than the 20 MB limit.*"empty.pdf" is empty/)
 expect(vi.mocked(request).mock.calls.some(([url])=>String(url).includes("/attachments"))).toBe(false)
})

it("shows a server refusal and drops the tile",async()=>{
 stageApi();mount();await screen.findByDisplayValue("recruiter@example.test")
 vi.mocked(request).mockImplementation(async(_url:string,init?:RequestInit)=>{if(init?.method==="POST")throw new ApiError('"cv.exe" was blocked because this file type can contain a virus.',400);return context})
 chooseFiles(pdf("cv.exe"))
 expect(await screen.findByText(/was blocked because this file type/)).toBeTruthy()
 expect(screen.queryByRole("group",{name:"Attached files"})).toBeNull()
})

it("attaches dropped and pasted files and shows the drop hint while dragging",async()=>{
 stageApi();mount();await screen.findByDisplayValue("recruiter@example.test")
 const editor=document.querySelector(".reply-editor") as HTMLElement
 fireEvent.dragEnter(editor,{dataTransfer:{types:["Files"],files:[]}})
 expect(screen.getByText("Drop files here to attach")).toBeTruthy()
 fireEvent.drop(editor,{dataTransfer:{types:["Files"],files:[pdf("dropped.pdf")]}})
 expect(await screen.findByText("dropped.pdf")).toBeTruthy()
 expect(screen.queryByText("Drop files here to attach")).toBeNull()
 fireEvent.paste(screen.getByRole("textbox",{name:"Your reply"}),{clipboardData:{files:[new File([new Uint8Array(10)],"image.png",{type:"image/png"})]}})
 expect(await screen.findByText("image001.png")).toBeTruthy()
})

it("reminds once when the message mentions an attachment but has none",async()=>{
 stageApi();vi.mocked(api.post).mockResolvedValue({ok:true})
 mount();await screen.findByDisplayValue("recruiter@example.test")
 fireEvent.change(screen.getByRole("textbox",{name:"Your reply"}),{target:{value:"My resume is attached."}})
 fireEvent.click(screen.getByRole("button",{name:"Send"}))
 expect(await screen.findByText("Did you forget to attach a file?")).toBeTruthy()
 expect(api.post).not.toHaveBeenCalled()
 fireEvent.click(screen.getByRole("button",{name:"Don't send"}))
 expect(api.post).not.toHaveBeenCalled()
 fireEvent.click(screen.getByRole("button",{name:"Send"}))
 fireEvent.click(await screen.findByRole("button",{name:"Send anyway"}))
 await waitFor(()=>expect(api.post).toHaveBeenCalledTimes(1))
})

it("does not remind when a file is attached",async()=>{
 stageApi();vi.mocked(api.post).mockResolvedValue({ok:true})
 mount();await screen.findByDisplayValue("recruiter@example.test")
 chooseFiles(pdf());await screen.findByText("cv.pdf")
 fireEvent.change(screen.getByRole("textbox",{name:"Your reply"}),{target:{value:"See attached."}})
 fireEvent.click(screen.getByRole("button",{name:"Send"}))
 await waitFor(()=>expect(api.post).toHaveBeenCalledTimes(1))
 expect(screen.queryByText("Did you forget to attach a file?")).toBeNull()
})
